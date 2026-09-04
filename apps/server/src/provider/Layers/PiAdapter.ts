import {
  EventId,
  type PiSettings,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderUserInputAnswers,
  RuntimeItemId,
  ThreadId,
  TurnId,
} from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import type { PiAdapterShape } from "../Services/PiAdapter.ts";

const PROVIDER = ProviderDriverKind.make("pi");
const PI_RESUME_VERSION = 1 as const;
const encodePiJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodePiJson = Schema.decodeUnknownExit(Schema.fromJsonString(Schema.Unknown));

interface PiRpcResponse {
  readonly type: "response";
  readonly id?: string;
  readonly command?: string;
  readonly success: boolean;
  readonly data?: unknown;
  readonly error?: string;
}

interface PiSessionContext {
  session: ProviderSession;
  readonly scope: Scope.Closeable;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly commandQueue: Queue.Queue<string>;
  readonly pendingResponses: Map<
    string,
    Deferred.Deferred<PiRpcResponse, ProviderAdapterRequestError>
  >;
  readonly commandSemaphore: Semaphore.Semaphore;
  readonly turns: Array<{ readonly id: TurnId; readonly items: Array<unknown> }>;
  readonly assistantItemIds: Map<number, string>;
  activeTurnId: TurnId | undefined;
  stopped: boolean;
}

export interface PiAdapterLiveOptions {
  readonly instanceId?: ProviderInstanceId;
  readonly environment?: NodeJS.ProcessEnv;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const textFromContent = (value: unknown): string | undefined => {
  if (!Array.isArray(value)) return undefined;
  const text = value
    .filter((entry): entry is Record<string, unknown> => isRecord(entry) && entry.type === "text")
    .map((entry) => (typeof entry.text === "string" ? entry.text : ""))
    .join("");
  return text.length > 0 ? text : undefined;
};

const parsePiResume = (value: unknown): { readonly sessionPath: string } | undefined => {
  if (!isRecord(value) || value.schemaVersion !== PI_RESUME_VERSION) return undefined;
  return typeof value.sessionPath === "string" && value.sessionPath.trim()
    ? { sessionPath: value.sessionPath.trim() }
    : undefined;
};

const parsePiModel = (value: string | undefined) => {
  if (!value || value === "default") return undefined;
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  return { provider: value.slice(0, separator), modelId: value.slice(separator + 1) };
};

const toolItemType = (name: string) => {
  if (name === "bash") return "command_execution" as const;
  if (["edit", "write", "apply_patch"].includes(name)) return "file_change" as const;
  if (["read", "grep", "find", "ls"].includes(name)) return "file_change" as const;
  return "dynamic_tool_call" as const;
};

export function makePiAdapter(settings: PiSettings, options?: PiAdapterLiveOptions) {
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* Crypto.Crypto;
    const instanceId = options?.instanceId ?? ProviderInstanceId.make("pi");
    const events = yield* Queue.unbounded<ProviderRuntimeEvent>();
    const sessions = new Map<ThreadId, PiSessionContext>();
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    const makeId = crypto.randomUUIDv4.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "crypto/randomUUIDv4",
            detail: "Failed to create a Pi RPC identifier.",
            cause,
          }),
      ),
    );

    const emit = (
      context: PiSessionContext,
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
      context: PiSessionContext,
      patch: Partial<ProviderSession>,
      state: "ready" | "running" | "error",
      reason?: string,
    ) =>
      Effect.gen(function* () {
        context.session = { ...context.session, ...patch, status: state, updatedAt: yield* nowIso };
        yield* emit(context, {
          type: "session.state.changed",
          ...(context.activeTurnId ? { turnId: context.activeTurnId } : {}),
          payload: { state, ...(reason ? { reason } : {}) },
        });
      });

    const stopContext = Effect.fn("stopPiContext")(function* (context: PiSessionContext) {
      if (context.stopped) return;
      context.stopped = true;
      sessions.delete(context.session.threadId);
      const error = new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "session.stop",
        detail: "Pi session stopped.",
      });
      yield* Effect.forEach(
        context.pendingResponses.values(),
        (response) => Deferred.fail(response, error).pipe(Effect.ignore),
        { discard: true },
      );
      context.pendingResponses.clear();
      yield* Queue.shutdown(context.commandQueue);
      yield* Scope.close(context.scope, Exit.void).pipe(Effect.ignore);
    });

    const sendCommand = Effect.fn("sendPiCommand")(function* (
      context: PiSessionContext,
      command: Record<string, unknown>,
    ) {
      if (context.stopped) {
        return yield* new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId: context.session.threadId,
          detail: "Pi session is closed.",
        });
      }
      return yield* context.commandSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const id = yield* makeId;
          const response = yield* Deferred.make<PiRpcResponse, ProviderAdapterRequestError>();
          context.pendingResponses.set(id, response);
          const result = yield* Queue.offer(
            context.commandQueue,
            `${encodePiJson({ ...command, id })}\n`,
          ).pipe(
            Effect.andThen(Deferred.await(response)),
            Effect.ensuring(Effect.sync(() => context.pendingResponses.delete(id))),
          );
          if (!result.success) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: String(command.type ?? "unknown"),
              detail: result.error?.trim() || "Pi rejected the command.",
              cause: result,
            });
          }
          return result.data;
        }),
      );
    });

    const settleTurn = Effect.fn("settlePiTurn")(function* (
      context: PiSessionContext,
      state: "completed" | "failed" | "interrupted",
      reason?: string,
    ) {
      const turnId = context.activeTurnId;
      if (!turnId) return;
      context.activeTurnId = undefined;
      yield* emit(context, {
        type: "turn.completed",
        turnId,
        payload: { state, ...(reason ? { reason } : {}) },
      });
      yield* updateSession(context, { activeTurnId: undefined }, "ready");
    });

    const handleEvent = Effect.fn("handlePiEvent")(function* (
      context: PiSessionContext,
      payload: Record<string, unknown>,
    ) {
      const type = typeof payload.type === "string" ? payload.type : "";
      if (type === "response") {
        const response = payload as unknown as PiRpcResponse;
        if (response.id) {
          const deferred = context.pendingResponses.get(response.id);
          if (deferred) yield* Deferred.succeed(deferred, response).pipe(Effect.ignore);
        }
        return;
      }

      const turnId = context.activeTurnId;
      if (type === "message_update" && isRecord(payload.assistantMessageEvent)) {
        const update = payload.assistantMessageEvent;
        const updateType = typeof update.type === "string" ? update.type : "";
        const contentIndex = typeof update.contentIndex === "number" ? update.contentIndex : 0;
        const itemId = context.assistantItemIds.get(contentIndex) ?? `assistant:${contentIndex}`;
        context.assistantItemIds.set(contentIndex, itemId);
        if (updateType === "text_start" || updateType === "thinking_start") {
          yield* emit(context, {
            type: "item.started",
            ...(turnId ? { turnId } : {}),
            itemId: RuntimeItemId.make(itemId),
            payload: {
              itemType: updateType === "thinking_start" ? "reasoning" : "assistant_message",
              title: updateType === "thinking_start" ? "Reasoning" : "Assistant message",
            },
            raw: { source: "pi.rpc", payload },
          });
          return;
        }
        if (
          (updateType === "text_delta" || updateType === "thinking_delta") &&
          typeof update.delta === "string"
        ) {
          yield* emit(context, {
            type: "content.delta",
            ...(turnId ? { turnId } : {}),
            itemId: RuntimeItemId.make(itemId),
            payload: {
              streamKind: updateType === "thinking_delta" ? "reasoning_text" : "assistant_text",
              delta: update.delta,
            },
            raw: { source: "pi.rpc", payload },
          });
          return;
        }
        if (updateType === "text_end" || updateType === "thinking_end") {
          yield* emit(context, {
            type: "item.completed",
            ...(turnId ? { turnId } : {}),
            itemId: RuntimeItemId.make(itemId),
            payload: {
              itemType: updateType === "thinking_end" ? "reasoning" : "assistant_message",
              status: "completed",
              title: updateType === "thinking_end" ? "Reasoning" : "Assistant message",
              ...(typeof update.content === "string" && update.content
                ? { detail: update.content }
                : {}),
            },
            raw: { source: "pi.rpc", payload },
          });
        }
        return;
      }

      if (type === "tool_execution_start" && typeof payload.toolCallId === "string") {
        const toolName = typeof payload.toolName === "string" ? payload.toolName : "Tool";
        yield* emit(context, {
          type: "item.started",
          ...(turnId ? { turnId } : {}),
          itemId: RuntimeItemId.make(payload.toolCallId),
          payload: {
            itemType: toolItemType(toolName),
            title: toolName,
            ...(isRecord(payload.args) ? { data: payload.args } : {}),
          },
          raw: { source: "pi.rpc", payload },
        });
        return;
      }

      if (type === "tool_execution_update" && typeof payload.toolCallId === "string") {
        const toolName = typeof payload.toolName === "string" ? payload.toolName : "Tool";
        const detail = isRecord(payload.partialResult)
          ? textFromContent(payload.partialResult.content)
          : undefined;
        yield* emit(context, {
          type: "item.updated",
          ...(turnId ? { turnId } : {}),
          itemId: RuntimeItemId.make(payload.toolCallId),
          payload: {
            itemType: toolItemType(toolName),
            status: "inProgress",
            title: toolName,
            ...(detail ? { detail } : {}),
          },
          raw: { source: "pi.rpc", payload },
        });
        return;
      }

      if (type === "tool_execution_end" && typeof payload.toolCallId === "string") {
        const toolName = typeof payload.toolName === "string" ? payload.toolName : "Tool";
        const detail = isRecord(payload.result)
          ? textFromContent(payload.result.content)
          : undefined;
        yield* emit(context, {
          type: "item.completed",
          ...(turnId ? { turnId } : {}),
          itemId: RuntimeItemId.make(payload.toolCallId),
          payload: {
            itemType: toolItemType(toolName),
            status: payload.isError === true ? "failed" : "completed",
            title: toolName,
            ...(detail ? { detail } : {}),
          },
          raw: { source: "pi.rpc", payload },
        });
        return;
      }

      if (type === "agent_settled") {
        yield* settleTurn(context, "completed");
        return;
      }

      if (type === "extension_ui_request" && typeof payload.id === "string") {
        const method = typeof payload.method === "string" ? payload.method : "";
        if (["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"].includes(method)) {
          return;
        }
        yield* emit(context, {
          type: "runtime.warning",
          ...(turnId ? { turnId } : {}),
          payload: { message: "Pi extension UI requests are not supported by T3 Code." },
          raw: { source: "pi.rpc", payload },
        });
        yield* Queue.offer(
          context.commandQueue,
          `${encodePiJson({ type: "extension_ui_response", id: payload.id, cancelled: true })}\n`,
        ).pipe(Effect.ignore);
      }
    });

    const startSession: PiAdapterShape["startSession"] = (input) =>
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
          const model =
            input.modelSelection?.instanceId === instanceId
              ? input.modelSelection.model
              : undefined;
          const child = yield* spawner
            .spawn(
              ChildProcess.make(settings.binaryPath, ["--mode", "rpc"], {
                cwd: input.cwd ?? process.cwd(),
                ...(options?.environment ? { env: options.environment, extendEnv: true } : {}),
              }),
            )
            .pipe(
              Effect.provideService(Scope.Scope, scope),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapterProcessError({
                    provider: PROVIDER,
                    threadId: input.threadId,
                    detail: "Failed to start Pi RPC mode.",
                    cause,
                  }),
              ),
            );
          const createdAt = yield* nowIso;
          const context: PiSessionContext = {
            session: {
              provider: PROVIDER,
              providerInstanceId: instanceId,
              status: "connecting",
              runtimeMode: input.runtimeMode,
              ...(input.cwd ? { cwd: input.cwd } : {}),
              ...(model && model !== "default" ? { model } : {}),
              threadId: input.threadId,
              createdAt,
              updatedAt: createdAt,
            },
            scope,
            child,
            commandQueue: yield* Queue.unbounded<string>(),
            pendingResponses: new Map(),
            commandSemaphore: yield* Semaphore.make(1),
            turns: [],
            assistantItemIds: new Map(),
            activeTurnId: undefined,
            stopped: false,
          };
          let remainder = "";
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
                      message: "Pi RPC input stream failed.",
                      class: "transport_error",
                      detail: cause,
                    },
                  }),
            ),
            Effect.forkIn(scope),
          );
          const readStdoutChunk = (chunk: string) =>
            Effect.forEach(
              (() => {
                remainder += chunk;
                const lines = remainder.split("\n");
                remainder = lines.pop() ?? "";
                return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
              })(),
              (line) => {
                if (!line) return Effect.void;
                const decoded = decodePiJson(line);
                return Exit.isSuccess(decoded) && isRecord(decoded.value)
                  ? handleEvent(context, decoded.value)
                  : emit(context, {
                      type: "runtime.warning",
                      payload: { message: "Pi emitted an invalid RPC record." },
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
                      message: "Pi RPC output stream failed.",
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
                    const message = `Pi exited with code ${String(code)}.`;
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
                    yield* settleTurn(context, "failed", message);
                    yield* emit(context, {
                      type: "session.exited",
                      payload: { reason: message, recoverable: false, exitKind: "error" },
                    });
                  }),
            ),
            Effect.catchCause(() => Effect.void),
            Effect.forkIn(scope),
          );

          const resume = parsePiResume(input.resumeCursor);
          if (resume)
            yield* sendCommand(context, {
              type: "switch_session",
              sessionPath: resume.sessionPath,
            });
          const selectedModel = parsePiModel(model);
          if (selectedModel) yield* sendCommand(context, { type: "set_model", ...selectedModel });
          if (input.title)
            yield* sendCommand(context, { type: "set_session_name", name: input.title });
          const state = yield* sendCommand(context, { type: "get_state" });
          if (
            isRecord(state) &&
            typeof state.sessionFile === "string" &&
            state.sessionFile.trim()
          ) {
            context.session = {
              ...context.session,
              resumeCursor: {
                schemaVersion: PI_RESUME_VERSION,
                sessionPath: state.sessionFile.trim(),
              },
            };
          }
          context.session = { ...context.session, status: "ready", updatedAt: yield* nowIso };
          sessions.set(input.threadId, context);
          keepScope = true;
          yield* emit(context, {
            type: "session.started",
            payload: {
              message: "Pi RPC session started.",
              ...(context.session.resumeCursor ? { resume: context.session.resumeCursor } : {}),
            },
          });
          yield* emit(context, { type: "session.state.changed", payload: { state: "ready" } });
          yield* emit(context, { type: "thread.started", payload: {} });
          return context.session;
        }),
      );

    const sendTurn: PiAdapterShape["sendTurn"] = (input) =>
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
            issue: "Pi attachments are not supported yet.",
          });
        }
        const message = input.input?.trim();
        if (!message) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: "Pi requires a non-empty prompt.",
          });
        }
        const selectedModel =
          input.modelSelection?.instanceId === instanceId ? input.modelSelection.model : undefined;
        const nextModel = parsePiModel(selectedModel);
        if (nextModel && selectedModel !== context.session.model) {
          yield* sendCommand(context, { type: "set_model", ...nextModel });
          context.session = { ...context.session, model: selectedModel };
        }
        // Pi folds a steer into its running agent loop, so keep the existing
        // T3 turn rather than rebinding in-flight output to a new user prompt.
        const steeringTurnId = context.activeTurnId;
        const turnId = steeringTurnId ?? TurnId.make(yield* makeId);
        if (steeringTurnId === undefined) {
          context.activeTurnId = turnId;
          context.assistantItemIds.clear();
          context.turns.push({ id: turnId, items: [] });
          context.session = { ...context.session, activeTurnId: turnId };
          yield* updateSession(context, {}, "running");
          yield* emit(context, { type: "turn.started", turnId, payload: {} });
        }
        yield* sendCommand(context, {
          type: steeringTurnId === undefined ? "prompt" : "steer",
          message,
        }).pipe(
          Effect.catch((error) =>
            settleTurn(context, "failed", error.message).pipe(Effect.andThen(Effect.fail(error))),
          ),
        );
        return {
          threadId: input.threadId,
          turnId,
          ...(context.session.resumeCursor ? { resumeCursor: context.session.resumeCursor } : {}),
        };
      });

    const interruptTurn: PiAdapterShape["interruptTurn"] = (threadId, turnId) =>
      Effect.gen(function* () {
        const context = sessions.get(threadId);
        if (!context) return;
        if (turnId && context.activeTurnId && turnId !== context.activeTurnId) return;
        const activeTurnId = context.activeTurnId;
        yield* sendCommand(context, { type: "abort" });
        if (activeTurnId) yield* settleTurn(context, "interrupted", "Interrupted by user.");
      });

    const unsupported = (operation: string) =>
      new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation,
        issue: "Pi RPC does not expose this T3 Code interaction.",
      });

    yield* Effect.addFinalizer(() =>
      Effect.forEach(sessions.values(), stopContext, {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.ensuring(Queue.shutdown(events))),
    );

    return {
      provider: PROVIDER,
      capabilities: { sessionModelSwitch: "in-session" },
      startSession,
      sendTurn,
      interruptTurn,
      respondToRequest: () => Effect.fail(unsupported("respondToRequest")),
      respondToUserInput: () => Effect.fail(unsupported("respondToUserInput")),
      stopSession: (threadId) =>
        Effect.gen(function* () {
          const context = sessions.get(threadId);
          if (context) yield* stopContext(context);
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
            issue: `Pi rollback is not available for thread '${threadId}'.`,
          }),
        ),
      stopAll: () =>
        Effect.forEach(sessions.values(), stopContext, { concurrency: "unbounded", discard: true }),
      streamEvents: Stream.fromQueue(events),
    } satisfies PiAdapterShape;
  });
}
