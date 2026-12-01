import {
  type CanonicalItemType,
  type CanonicalRequestType,
  EventId,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderSessionStartInput,
  type RpiSettings,
  RuntimeItemId,
  RuntimeRequestId,
  ThreadId,
  TurnId,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import { buildRuntimeInstructions } from "../RuntimeInstructions.ts";
import type { RpiAdapterShape } from "../Services/RpiAdapter.ts";
import { nonEmptyTrimmed } from "../providerSnapshot.ts";
import { buildRpiProcessEnv } from "./RpiProvider.ts";

const PROVIDER = ProviderDriverKind.make("rpi");
const RPI_RESUME_VERSION = 1 as const;
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Unknown));

interface JsonRpcResponse {
  readonly id: number;
  readonly result?: unknown;
  readonly error?: {
    readonly code?: number;
    readonly message?: string;
  };
}

interface RpiSessionContext {
  session: ProviderSession;
  readonly rpiSessionId: string;
  readonly scope: Scope.Closeable;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly commandQueue: Queue.Queue<string>;
  readonly pendingResponses: Map<number, Deferred.Deferred<unknown, ProviderAdapterRequestError>>;
  nextRequestId: number;
  readonly commandSemaphore: Semaphore.Semaphore;
  readonly turns: Array<{ readonly id: TurnId; readonly items: Array<unknown> }>;
  activeTurnId: TurnId | undefined;
  stopped: boolean;
  assistantStep: number;
  openAssistantItemId: string | undefined;
  openReasoningItemId: string | undefined;
  readonly pendingApprovals: Map<string, CanonicalRequestType>;
  fallbackToolSeq: number;
}

export interface RpiAdapterLiveOptions {
  readonly instanceId?: ProviderInstanceId;
  readonly environment?: NodeJS.ProcessEnv;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const parseRpiResume = (value: unknown): { readonly sessionId: string } | undefined => {
  if (!isRecord(value) || value.schemaVersion !== RPI_RESUME_VERSION) return undefined;
  const sessionId =
    typeof value.sessionId === "string" ? nonEmptyTrimmed(value.sessionId) : undefined;
  return sessionId ? { sessionId } : undefined;
};

const resolveApprovalMode = (input: ProviderSessionStartInput): "read-only" | "ask" | "auto" => {
  if (input.sandboxMode === "read-only") return "read-only";
  if (input.runtimeMode === "approval-required") return "ask";
  return "auto";
};

const toolItemType = (name: string): CanonicalItemType => {
  if (name === "bash") return "command_execution";
  if (["read", "write", "edit", "ls", "grep", "find"].includes(name)) return "file_change";
  return "dynamic_tool_call";
};

const approvalRequestType = (toolName: string): CanonicalRequestType => {
  if (toolName === "bash") return "command_execution_approval";
  if (toolName === "write" || toolName === "edit") return "file_change_approval";
  if (toolName === "read") return "file_read_approval";
  return "unknown";
};

const toNonNegativeInt = (value: unknown): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
};

const toPositiveInt = (value: unknown): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const int = Math.trunc(value);
  return int > 0 ? int : undefined;
};

export function makeRpiAdapter(settings: RpiSettings, options?: RpiAdapterLiveOptions) {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* Crypto.Crypto;
    const instanceId = options?.instanceId ?? ProviderInstanceId.make("rpi");
    const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const sessions = new Map<ThreadId, RpiSessionContext>();
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

    const makeId = crypto.randomUUIDv4.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "crypto/randomUUIDv4",
            detail: "Failed to create an rpi RPC identifier.",
            cause,
          }),
      ),
    );

    const emit = (
      context: Pick<RpiSessionContext, "session">,
      event: Omit<
        ProviderRuntimeEvent,
        "eventId" | "provider" | "providerInstanceId" | "threadId" | "createdAt"
      >,
    ) =>
      Effect.all({ eventId: makeId.pipe(Effect.map(EventId.make)), createdAt: nowIso }).pipe(
        Effect.flatMap(({ eventId, createdAt }) =>
          Queue.offer(events, {
            eventId,
            provider: PROVIDER,
            providerInstanceId: instanceId,
            threadId: context.session.threadId,
            createdAt,
            ...event,
          } as ProviderRuntimeEvent),
        ),
        Effect.asVoid,
      );

    const updateSession = (
      context: RpiSessionContext,
      patch: Partial<ProviderSession>,
      state: "ready" | "running" | "error",
      reason?: string,
    ) =>
      Effect.gen(function* () {
        context.session = { ...context.session, ...patch, status: state, updatedAt: yield* nowIso };
        const trimmedReason = nonEmptyTrimmed(reason);
        yield* emit(context, {
          type: "session.state.changed",
          ...(context.activeTurnId ? { turnId: context.activeTurnId } : {}),
          payload: { state, ...(trimmedReason ? { reason: trimmedReason } : {}) },
        });
      });

    const closeOpenMessageItems = Effect.fn("closeOpenRpiMessageItems")(function* (
      context: RpiSessionContext,
      turnId: TurnId | undefined,
      rawPayload: unknown,
    ) {
      if (context.openReasoningItemId) {
        const itemId = context.openReasoningItemId;
        context.openReasoningItemId = undefined;
        yield* emit(context, {
          type: "item.completed",
          ...(turnId ? { turnId } : {}),
          itemId: RuntimeItemId.make(itemId),
          payload: {
            itemType: "reasoning",
            status: "completed",
            title: "Reasoning",
          },
          raw: { source: "rpi.jsonrpc", payload: rawPayload },
        });
      }
      if (context.openAssistantItemId) {
        const itemId = context.openAssistantItemId;
        context.openAssistantItemId = undefined;
        yield* emit(context, {
          type: "item.completed",
          ...(turnId ? { turnId } : {}),
          itemId: RuntimeItemId.make(itemId),
          payload: {
            itemType: "assistant_message",
            status: "completed",
            title: "Assistant message",
          },
          raw: { source: "rpi.jsonrpc", payload: rawPayload },
        });
      }
    });

    const resolvePendingApprovals = Effect.fn("resolvePendingRpiApprovals")(function* (
      context: RpiSessionContext,
      decision: ProviderApprovalDecision,
    ) {
      const entries = [...context.pendingApprovals.entries()];
      context.pendingApprovals.clear();
      const turnId = context.activeTurnId;
      for (const [requestId, requestType] of entries) {
        yield* emit(context, {
          type: "request.resolved",
          ...(turnId ? { turnId } : {}),
          requestId: RuntimeRequestId.make(requestId),
          payload: {
            requestType,
            decision,
          },
          raw: {
            source: "rpi.jsonrpc",
            payload: { requestId, decision },
          },
        });
      }
    });

    const settleTurn = Effect.fn("settleRpiTurn")(function* (
      context: RpiSessionContext,
      state: "completed" | "failed" | "interrupted",
      options?: {
        readonly errorMessage?: string | undefined;
        readonly tokenUsage?: TurnTokenUsage | undefined;
        readonly rawPayload?: unknown;
      },
    ) {
      const turnId = context.activeTurnId;
      if (!turnId) return;
      yield* closeOpenMessageItems(context, turnId, options?.rawPayload ?? {});
      if (state !== "completed") {
        yield* resolvePendingApprovals(context, "cancel");
      }
      context.activeTurnId = undefined;
      const trimmedError = nonEmptyTrimmed(options?.errorMessage);
      yield* emit(context, {
        type: "turn.completed",
        turnId,
        payload: {
          state,
          ...(trimmedError ? { errorMessage: trimmedError } : {}),
          ...(options?.tokenUsage ? { tokenUsage: options.tokenUsage } : {}),
        },
        ...(options?.rawPayload !== undefined
          ? { raw: { source: "rpi.jsonrpc" as const, payload: options.rawPayload } }
          : {}),
      });
      yield* updateSession(context, { activeTurnId: undefined }, "ready");
    });

    const sendRpc = Effect.fn("sendRpiRpc")(function* (
      context: RpiSessionContext,
      method: string,
      params: Record<string, unknown>,
    ) {
      if (context.stopped) {
        return yield* new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId: context.session.threadId,
          detail: "rpi session is closed.",
        });
      }
      return yield* context.commandSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const id = context.nextRequestId;
          context.nextRequestId += 1;
          const deferred = yield* Deferred.make<unknown, ProviderAdapterRequestError>();
          context.pendingResponses.set(id, deferred);
          const payload = encodeJson({ jsonrpc: "2.0", id, method, params });
          return yield* Queue.offer(context.commandQueue, `${payload}\n`).pipe(
            Effect.andThen(Deferred.await(deferred)),
            Effect.ensuring(Effect.sync(() => context.pendingResponses.delete(id))),
          );
        }),
      );
    });

    const stopContext = Effect.fn("stopRpiContext")(function* (
      context: RpiSessionContext,
      sendStopRpc = true,
    ) {
      if (context.stopped) return;
      if (sendStopRpc && context.rpiSessionId) {
        yield* sendRpc(context, "session/stop", { sessionId: context.rpiSessionId }).pipe(
          Effect.timeoutOption("500 millis"),
          Effect.ignore,
        );
        yield* Queue.offer(
          context.commandQueue,
          `${encodeJson({ jsonrpc: "2.0", method: "notifications/exit" })}\n`,
        ).pipe(Effect.ignore);
      }
      context.stopped = true;
      sessions.delete(context.session.threadId);
      const error = new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "session/stop",
        detail: "rpi session stopped.",
      });
      yield* Effect.forEach(
        context.pendingResponses.values(),
        (response) => Deferred.fail(response, error).pipe(Effect.ignore),
        { discard: true },
      );
      context.pendingResponses.clear();
      context.pendingApprovals.clear();
      yield* Queue.shutdown(context.commandQueue);
      yield* Scope.close(context.scope, Exit.void).pipe(Effect.ignore);
    });

    const handleEventNotification = Effect.fn("handleRpiEventNotification")(function* (
      context: RpiSessionContext,
      params: Record<string, unknown>,
    ) {
      const eventType = typeof params.type === "string" ? params.type : "";
      const payload = isRecord(params.payload) ? params.payload : {};
      const paramTurnId =
        typeof params.turnId === "string" ? nonEmptyTrimmed(params.turnId) : undefined;
      const turnId = context.activeTurnId ?? (paramTurnId ? TurnId.make(paramTurnId) : undefined);

      if (eventType === "turn.started") {
        return;
      }

      if (eventType === "reasoning.delta") {
        const delta = typeof payload.delta === "string" ? payload.delta : "";
        if (!delta) return;
        if (!context.openReasoningItemId) {
          context.openReasoningItemId = `${turnId ?? "turn"}:reasoning:${context.assistantStep}`;
          yield* emit(context, {
            type: "item.started",
            ...(turnId ? { turnId } : {}),
            itemId: RuntimeItemId.make(context.openReasoningItemId),
            payload: {
              itemType: "reasoning",
              title: "Reasoning",
            },
            raw: { source: "rpi.jsonrpc", payload },
          });
        }
        yield* emit(context, {
          type: "content.delta",
          ...(turnId ? { turnId } : {}),
          itemId: RuntimeItemId.make(context.openReasoningItemId),
          payload: {
            streamKind: "reasoning_text",
            delta,
          },
          raw: { source: "rpi.jsonrpc", payload },
        });
        return;
      }

      if (eventType === "text.delta") {
        const delta = typeof payload.delta === "string" ? payload.delta : "";
        if (!delta) return;
        if (!context.openAssistantItemId) {
          context.openAssistantItemId = `${turnId ?? "turn"}:assistant:${context.assistantStep}`;
          yield* emit(context, {
            type: "item.started",
            ...(turnId ? { turnId } : {}),
            itemId: RuntimeItemId.make(context.openAssistantItemId),
            payload: {
              itemType: "assistant_message",
              title: "Assistant message",
            },
            raw: { source: "rpi.jsonrpc", payload },
          });
        }
        yield* emit(context, {
          type: "content.delta",
          ...(turnId ? { turnId } : {}),
          itemId: RuntimeItemId.make(context.openAssistantItemId),
          payload: {
            streamKind: "assistant_text",
            delta,
          },
          raw: { source: "rpi.jsonrpc", payload },
        });
        return;
      }

      if (eventType === "assistant.messageEnded") {
        yield* closeOpenMessageItems(context, turnId, payload);
        context.assistantStep += 1;
        return;
      }

      if (eventType === "tool.started") {
        yield* closeOpenMessageItems(context, turnId, payload);
        const name =
          nonEmptyTrimmed(typeof payload.name === "string" ? payload.name : undefined) ?? "Tool";
        const callId =
          nonEmptyTrimmed(typeof payload.callId === "string" ? payload.callId : undefined) ??
          (() => {
            context.fallbackToolSeq += 1;
            return `${turnId ?? "turn"}:tool-${context.fallbackToolSeq}`;
          })();
        yield* emit(context, {
          type: "item.started",
          ...(turnId ? { turnId } : {}),
          itemId: RuntimeItemId.make(callId),
          payload: {
            itemType: toolItemType(name),
            title: name,
            ...(payload.input !== undefined ? { data: payload.input } : {}),
          },
          raw: { source: "rpi.jsonrpc", payload },
        });
        return;
      }

      if (eventType === "tool.completed") {
        const name =
          nonEmptyTrimmed(typeof payload.name === "string" ? payload.name : undefined) ?? "Tool";
        const callId =
          nonEmptyTrimmed(typeof payload.callId === "string" ? payload.callId : undefined) ??
          (() => {
            context.fallbackToolSeq += 1;
            return `${turnId ?? "turn"}:tool-${context.fallbackToolSeq}`;
          })();
        const detail = nonEmptyTrimmed(
          typeof payload.output === "string" ? payload.output : undefined,
        );
        const diff = typeof payload.diff === "string" ? payload.diff : undefined;
        const elapsedMs = toNonNegativeInt(payload.elapsedMs);
        const extraData: Record<string, unknown> = {};
        if (diff !== undefined && diff.length > 0) extraData.diff = diff;
        if (elapsedMs !== undefined) extraData.elapsedMs = elapsedMs;

        yield* emit(context, {
          type: "item.completed",
          ...(turnId ? { turnId } : {}),
          itemId: RuntimeItemId.make(callId),
          payload: {
            itemType: toolItemType(name),
            status: payload.isError === true ? "failed" : "completed",
            title: name,
            ...(detail ? { detail } : {}),
            ...(Object.keys(extraData).length > 0 ? { data: extraData } : {}),
          },
          raw: { source: "rpi.jsonrpc", payload },
        });

        if (diff && diff.trim().length > 0) {
          yield* emit(context, {
            type: "turn.diff.updated",
            ...(turnId ? { turnId } : {}),
            payload: {
              unifiedDiff: diff,
            },
            raw: { source: "rpi.jsonrpc", payload },
          });
        }
        return;
      }

      if (eventType === "tool.approvalRequested") {
        const requestId = nonEmptyTrimmed(
          typeof payload.requestId === "string" ? payload.requestId : undefined,
        );
        if (!requestId) return;
        const toolName =
          nonEmptyTrimmed(typeof payload.tool === "string" ? payload.tool : undefined) ?? "tool";
        const requestType = approvalRequestType(toolName);
        context.pendingApprovals.set(requestId, requestType);
        const detail = nonEmptyTrimmed(
          typeof payload.summary === "string" ? payload.summary : undefined,
        );
        yield* emit(context, {
          type: "request.opened",
          ...(turnId ? { turnId } : {}),
          requestId: RuntimeRequestId.make(requestId),
          payload: {
            requestType,
            ...(detail ? { detail } : {}),
            args: payload,
          },
          raw: { source: "rpi.jsonrpc", payload },
        });
        return;
      }

      if (eventType === "notice") {
        const message = nonEmptyTrimmed(
          typeof payload.message === "string" ? payload.message : undefined,
        );
        if (!message) return;
        yield* emit(context, {
          type: "runtime.warning",
          ...(turnId ? { turnId } : {}),
          payload: { message },
          raw: { source: "rpi.jsonrpc", payload },
        });
        return;
      }

      if (eventType === "turn.completed") {
        const rawState = typeof payload.state === "string" ? payload.state : "completed";
        const state: "completed" | "failed" | "interrupted" =
          rawState === "failed"
            ? "failed"
            : rawState === "interrupted" || rawState === "cancelled"
              ? "interrupted"
              : "completed";
        const reason = nonEmptyTrimmed(
          typeof payload.reason === "string" ? payload.reason : undefined,
        );
        const usage = isRecord(payload.usage) ? payload.usage : undefined;
        const inputTokens = usage ? toNonNegativeInt(usage.input_tokens) : undefined;
        const outputTokens = usage ? toNonNegativeInt(usage.output_tokens) : undefined;
        const contextWindow = toPositiveInt(payload.contextWindow);

        let tokenUsage: TurnTokenUsage | undefined;
        if (inputTokens !== undefined && outputTokens !== undefined) {
          tokenUsage = {
            usageScope: "main_agent",
            usageStatus: "complete",
            inputTokens,
            outputTokens,
            hasSubagents: false,
          };
          yield* emit(context, {
            type: "thread.token-usage.updated",
            ...(turnId ? { turnId } : {}),
            payload: {
              usage: {
                usedTokens: inputTokens + outputTokens,
                ...(contextWindow !== undefined ? { maxTokens: contextWindow } : {}),
                inputTokens,
                outputTokens,
                lastInputTokens: inputTokens,
                lastOutputTokens: outputTokens,
              },
            },
            raw: { source: "rpi.jsonrpc", payload },
          });
        }

        yield* settleTurn(context, state, {
          errorMessage: reason,
          tokenUsage,
          rawPayload: payload,
        });
      }
    });

    const handleStdoutMessage = Effect.fn("handleRpiStdoutMessage")(function* (
      context: RpiSessionContext,
      message: Record<string, unknown>,
    ) {
      if (typeof message.id === "number") {
        const response = message as unknown as JsonRpcResponse;
        const deferred = context.pendingResponses.get(response.id);
        if (!deferred) return;
        if (isRecord(response.error)) {
          const detail =
            nonEmptyTrimmed(
              typeof response.error.message === "string" ? response.error.message : undefined,
            ) ?? "rpi RPC request failed.";
          yield* Deferred.fail(
            deferred,
            new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "rpc",
              detail,
              cause: response.error,
            }),
          ).pipe(Effect.ignore);
        } else {
          yield* Deferred.succeed(deferred, response.result).pipe(Effect.ignore);
        }
        return;
      }

      if (message.method === "event" && isRecord(message.params)) {
        yield* handleEventNotification(context, message.params);
      }
    });

    const startSession: RpiAdapterShape["startSession"] = (input) =>
      Effect.scoped(
        Effect.gen(function* () {
          if (input.provider !== undefined && input.provider !== PROVIDER) {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startSession",
              issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
            });
          }
          const existing = sessions.get(input.threadId);
          if (existing) yield* stopContext(existing);

          const scope = yield* Scope.make("sequential");
          let keepScope = false;
          yield* Effect.addFinalizer(() =>
            keepScope ? Effect.void : Scope.close(scope, Exit.void),
          );

          const selectedModel =
            input.modelSelection?.instanceId === instanceId
              ? nonEmptyTrimmed(input.modelSelection.model)
              : undefined;
          const processEnv = buildRpiProcessEnv(settings, options?.environment);
          const child = yield* spawner
            .spawn(
              ChildProcess.make(settings.binaryPath, ["--mode", "rpc"], {
                cwd: input.cwd ?? process.cwd(),
                env: processEnv,
                extendEnv: true,
              }),
            )
            .pipe(
              Effect.provideService(Scope.Scope, scope),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapterProcessError({
                    provider: PROVIDER,
                    threadId: input.threadId,
                    detail: "Failed to start rpi RPC mode.",
                    cause,
                  }),
              ),
            );

          const createdAt = yield* nowIso;
          const context: RpiSessionContext = {
            session: {
              provider: PROVIDER,
              providerInstanceId: instanceId,
              status: "connecting",
              runtimeMode: input.runtimeMode,
              ...(input.cwd ? { cwd: input.cwd } : {}),
              ...(selectedModel && selectedModel !== "default" ? { model: selectedModel } : {}),
              threadId: input.threadId,
              createdAt,
              updatedAt: createdAt,
            },
            rpiSessionId: "",
            scope,
            child,
            commandQueue: yield* Queue.unbounded<string>(),
            pendingResponses: new Map(),
            nextRequestId: 1,
            commandSemaphore: yield* Semaphore.make(1),
            turns: [],
            activeTurnId: undefined,
            stopped: false,
            assistantStep: 0,
            openAssistantItemId: undefined,
            openReasoningItemId: undefined,
            pendingApprovals: new Map(),
            fallbackToolSeq: 0,
          };

          yield* Stream.run(
            Stream.encodeText(Stream.fromQueue(context.commandQueue)),
            child.stdin,
          ).pipe(
            Effect.catchCause((cause) =>
              context.stopped
                ? Effect.void
                : emit(context, {
                    type: "runtime.error",
                    ...(context.activeTurnId ? { turnId: context.activeTurnId } : {}),
                    payload: {
                      message: "rpi RPC input stream failed.",
                      class: "transport_error",
                      detail: cause,
                    },
                  }),
            ),
            Effect.forkIn(scope),
          );

          let remainder = "";
          const readStdoutChunk = (chunk: string) =>
            Effect.forEach(
              (() => {
                remainder += chunk;
                const lines = remainder.split("\n");
                remainder = lines.pop() ?? "";
                return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
              })(),
              (line) => {
                if (!line.trim()) return Effect.void;
                const decoded = decodeJson(line);
                return Exit.isSuccess(decoded) && isRecord(decoded.value)
                  ? handleStdoutMessage(context, decoded.value)
                  : emit(context, {
                      type: "runtime.warning",
                      payload: { message: "rpi emitted an invalid RPC record." },
                    });
              },
              { discard: true },
            );

          yield* child.stdout.pipe(
            Stream.decodeText(),
            Stream.runForEach(readStdoutChunk),
            Effect.catchCause((cause) =>
              context.stopped
                ? Effect.void
                : emit(context, {
                    type: "runtime.error",
                    ...(context.activeTurnId ? { turnId: context.activeTurnId } : {}),
                    payload: {
                      message: "rpi RPC output stream failed.",
                      class: "transport_error",
                      detail: cause,
                    },
                  }),
            ),
            Effect.forkIn(scope),
          );

          yield* child.exitCode.pipe(
            Effect.flatMap((code) =>
              context.stopped
                ? Effect.void
                : Effect.gen(function* () {
                    const message = `rpi exited with code ${String(code)}.`;
                    const error = new ProviderAdapterRequestError({
                      provider: PROVIDER,
                      method: "rpc",
                      detail: message,
                    });
                    yield* Effect.forEach(
                      context.pendingResponses.values(),
                      (response) => Deferred.fail(response, error).pipe(Effect.ignore),
                      { discard: true },
                    );
                    context.pendingResponses.clear();
                    yield* settleTurn(context, "failed", { errorMessage: message });
                    sessions.delete(context.session.threadId);
                    yield* emit(context, {
                      type: "session.exited",
                      payload: { reason: message, recoverable: false, exitKind: "error" },
                    });
                  }),
            ),
            Effect.catchCause(() => Effect.void),
            Effect.forkIn(scope),
          );

          yield* sendRpc(context, "initialize", {});

          const resume = parseRpiResume(input.resumeCursor);
          const systemInstructions = buildRuntimeInstructions({
            harness: "rpi",
            model: selectedModel ?? nonEmptyTrimmed(settings.model),
          });
          const startParams: Record<string, unknown> = {
            approvalMode: resolveApprovalMode(input),
            allowShell: settings.allowShell,
            systemInstructions,
            ...(resume ? { resumeSessionId: resume.sessionId } : {}),
            ...(selectedModel && selectedModel !== "default" ? { model: selectedModel } : {}),
          };

          const startResult = yield* sendRpc(context, "session/start", startParams);
          const rpiSessionId =
            isRecord(startResult) && typeof startResult.sessionId === "string"
              ? nonEmptyTrimmed(startResult.sessionId)
              : undefined;
          if (!rpiSessionId) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "session/start",
              detail: "rpi session/start did not return a sessionId.",
              cause: startResult,
            });
          }

          const resumeCursor =
            isRecord(startResult) && isRecord(startResult.resumeCursor)
              ? startResult.resumeCursor
              : { schemaVersion: RPI_RESUME_VERSION, sessionId: rpiSessionId };

          const mutableContext = context as { rpiSessionId: string };
          mutableContext.rpiSessionId = rpiSessionId;
          context.session = {
            ...context.session,
            status: "ready",
            resumeCursor,
            updatedAt: yield* nowIso,
          };
          sessions.set(input.threadId, context);
          keepScope = true;

          yield* emit(context, {
            type: "session.started",
            payload: {
              message: "rpi RPC session started.",
              resume: resumeCursor,
            },
          });
          yield* emit(context, { type: "session.state.changed", payload: { state: "ready" } });
          yield* emit(context, {
            type: "thread.started",
            payload: { providerThreadId: rpiSessionId },
          });
          return context.session;
        }),
      );

    const sendTurn: RpiAdapterShape["sendTurn"] = (input) =>
      Effect.gen(function* () {
        const context = sessions.get(input.threadId);
        if (!context) {
          return yield* new ProviderAdapterSessionNotFoundError({
            provider: PROVIDER,
            threadId: input.threadId,
          });
        }
        if (input.attachments && input.attachments.length > 0) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: "rpi attachments are not supported yet.",
          });
        }
        const message = nonEmptyTrimmed(input.input);
        if (!message) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: "rpi requires a non-empty prompt.",
          });
        }
        if (context.activeTurnId) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: "An rpi turn is already in progress on this thread.",
          });
        }

        const selectedModel =
          input.modelSelection?.instanceId === instanceId
            ? nonEmptyTrimmed(input.modelSelection.model)
            : undefined;
        const effectiveModel =
          selectedModel && selectedModel !== "default" ? selectedModel : context.session.model;

        const turnId = TurnId.make(yield* makeId);
        context.activeTurnId = turnId;
        context.assistantStep = 0;
        context.openAssistantItemId = undefined;
        context.openReasoningItemId = undefined;
        context.fallbackToolSeq = 0;
        context.turns.push({ id: turnId, items: [] });

        if (
          selectedModel &&
          selectedModel !== "default" &&
          selectedModel !== context.session.model
        ) {
          context.session = { ...context.session, model: selectedModel };
        }
        yield* updateSession(context, { activeTurnId: turnId }, "running");
        yield* emit(context, {
          type: "turn.started",
          turnId,
          payload: effectiveModel ? { model: effectiveModel } : {},
        });

        yield* sendRpc(context, "turn/start", {
          sessionId: context.rpiSessionId,
          turnId,
          input: message,
          ...(selectedModel && selectedModel !== "default" ? { model: selectedModel } : {}),
        }).pipe(
          Effect.catch((error) =>
            settleTurn(context, "failed", { errorMessage: error.message }).pipe(
              Effect.andThen(Effect.fail(error)),
            ),
          ),
        );

        return {
          threadId: input.threadId,
          turnId,
          ...(context.session.resumeCursor ? { resumeCursor: context.session.resumeCursor } : {}),
        };
      });

    const interruptTurn: RpiAdapterShape["interruptTurn"] = (threadId, turnId) =>
      Effect.gen(function* () {
        const context = sessions.get(threadId);
        if (!context) return;
        if (turnId && context.activeTurnId && turnId !== context.activeTurnId) return;
        yield* sendRpc(context, "turn/interrupt", {
          sessionId: context.rpiSessionId,
          ...(turnId ? { turnId } : {}),
        }).pipe(Effect.ignore);
        yield* resolvePendingApprovals(context, "cancel");
      });

    const respondToRequest: RpiAdapterShape["respondToRequest"] = (threadId, requestId, decision) =>
      Effect.gen(function* () {
        const context = sessions.get(threadId);
        if (!context) {
          return yield* new ProviderAdapterSessionNotFoundError({
            provider: PROVIDER,
            threadId,
          });
        }
        yield* sendRpc(context, "approval/respond", {
          sessionId: context.rpiSessionId,
          requestId,
          decision,
        });
        const requestType = context.pendingApprovals.get(requestId) ?? "unknown";
        context.pendingApprovals.delete(requestId);
        yield* emit(context, {
          type: "request.resolved",
          ...(context.activeTurnId ? { turnId: context.activeTurnId } : {}),
          requestId: RuntimeRequestId.make(requestId),
          payload: {
            requestType,
            decision,
          },
          raw: {
            source: "rpi.jsonrpc",
            payload: { requestId, decision },
          },
        });
      });

    yield* Effect.addFinalizer(() =>
      Effect.forEach(sessions.values(), (context) => stopContext(context, true), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.ensuring(Queue.shutdown(events))),
    );

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "in-session",
        supportsConversationRollback: false,
      },
      startSession,
      sendTurn,
      interruptTurn,
      respondToRequest,
      respondToUserInput: () =>
        Effect.fail(
          new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "respondToUserInput",
            issue: "rpi RPC does not expose structured user-input prompts.",
          }),
        ),
      stopSession: (threadId) =>
        Effect.gen(function* () {
          const context = sessions.get(threadId);
          if (context) yield* stopContext(context, true);
        }),
      listSessions: () => Effect.succeed([...sessions.values()].map((context) => context.session)),
      hasSession: (threadId) => Effect.succeed(sessions.has(threadId)),
      readThread: (threadId) => {
        const context = sessions.get(threadId);
        return context
          ? Effect.succeed({ threadId, turns: context.turns })
          : Effect.fail(new ProviderAdapterSessionNotFoundError({ provider: PROVIDER, threadId }));
      },
      rollbackThread: (threadId) =>
        Effect.fail(
          new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "rollbackThread",
            issue: `rpi rollback is not available for thread '${threadId}'.`,
          }),
        ),
      stopAll: () =>
        Effect.forEach(sessions.values(), (context) => stopContext(context, true), {
          concurrency: "unbounded",
          discard: true,
        }),
      streamEvents: Stream.fromQueue(events),
    } satisfies RpiAdapterShape;
  });
}
