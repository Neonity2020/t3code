import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderRef,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ProviderRequestKind,
  type ThreadTokenUsageSnapshot,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { nonEmptyTrimmed } from "@t3tools/provider-core/server/snapshotProbe";

import { RpiSettings } from "../settings.ts";
import {
  makeRpiRpcConnection,
  type RpiEventNotification,
  type RpiRpcConnection,
  rpiRecordField,
  rpiRecordNumber,
  rpiRecordString,
} from "./rpc.ts";
import { buildRpiProcessEnv } from "./status.ts";

export const RPI_PROVIDER = ProviderDriverKind.make("rpi");
const DEFAULT_RPI_SETTINGS = Schema.decodeSync(RpiSettings)({});

const RpiProviderCapabilitiesV2 = {
  runtimePolicy: { enforcement: "client-boundary" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: true,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface RpiAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: RpiSettings;
  readonly environment: NodeJS.ProcessEnv;
}

interface StreamItemState {
  readonly nativeItemId: string;
  readonly kind: "assistant_message" | "reasoning";
  text: string;
  completed: boolean;
  readonly startedAt: DateTime.Utc;
}

interface PendingApprovalState {
  readonly nativeRequestId: string;
  readonly requestKind: ProviderRequestKind;
  runtimeRequest: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
}

interface ActiveRpiTurn {
  readonly turnInput: ProviderAdapter.ProviderAdapterV2TurnInput;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  nextItemOrdinal: number;
  messageOrdinal: number;
  openAssistantItem: StreamItemState | null;
  openReasoningItem: StreamItemState | null;
  readonly toolArgs: Map<string, unknown>;
  readonly toolStartedAt: Map<string, DateTime.Utc>;
  fallbackToolSeq: number;
  interrupted: boolean;
  settled: boolean;
}

function providerRef(
  nativeId: string,
  strength: "strong" | "weak" = "strong",
): OrchestrationV2ProviderRef {
  return { driver: RPI_PROVIDER, nativeId, strength };
}

function resolveApprovalMode(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): "read-only" | "ask" | "auto" {
  if (runtimePolicy.sandboxPolicy === "read-only") return "read-only";
  if (runtimePolicy.runtimeMode === "approval-required") return "ask";
  return "auto";
}

function rpiApprovalRequestKind(toolName: string): ProviderRequestKind {
  if (toolName === "bash") return "command";
  if (toolName === "read") return "file-read";
  return "file-change";
}

function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

function toPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const int = Math.trunc(value);
  return int > 0 ? int : undefined;
}

export const makeRpiAdapterV2 = Effect.fn("makeRpiAdapterV2")(function* (
  options: RpiAdapterV2Options,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const host = yield* ProviderHost.ProviderHost;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: RPI_PROVIDER,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: RPI_PROVIDER,
    getCapabilities: Effect.fn("RpiAdapterV2.getCapabilities")(function () {
      return Effect.succeed(RpiProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("RpiAdapterV2.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("RpiAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
      const processEnv = buildRpiProcessEnv(options.settings, options.environment);

      const startConnection = Effect.fnUntraced(function* () {
        const connectionScope = yield* Scope.fork(scope, "sequential");
        return yield* Effect.gen(function* () {
          const connection = yield* makeRpiRpcConnection({
            command: options.settings.binaryPath || "rpi",
            args: ["--mode", "rpc"],
            cwd,
            env: processEnv,
          });
          yield* connection.request("initialize", {}).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver: RPI_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  cause,
                }),
            ),
          );
          return { connection, scope: connectionScope };
        }).pipe(
          Effect.provideService(Scope.Scope, connectionScope),
          Effect.onExit((exit) =>
            Exit.isFailure(exit) ? Scope.close(connectionScope, exit) : Effect.void,
          ),
        );
      });

      let started = yield* startConnection().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          cause._tag === "ProviderAdapterOpenSessionError"
            ? cause
            : new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: RPI_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
        ),
      );
      let connection: RpiRpcConnection = started.connection;

      const now = yield* DateTime.now;
      let sessionEntity: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: RPI_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: RpiProviderCapabilitiesV2,
        extensionStatuses: [],
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };

      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      const sessionEventPermit = yield* Semaphore.make(1);
      const pendingApprovals = new Map<string, PendingApprovalState>();
      const transcriptMessages: Array<OrchestrationV2ConversationMessage> = [];

      let providerThread: OrchestrationV2ProviderThread | null = null;
      let activeTurn: ActiveRpiTurn | null = null;
      let rpiSessionId: string | null = null;
      let closed = false;

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);

      const updateProviderSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = sessionEntity.lastError,
      ) {
        const updatedAt = yield* DateTime.now;
        sessionEntity = {
          ...sessionEntity,
          status,
          lastError,
          updatedAt,
        };
        yield* emit({
          type: "provider_session.updated",
          driver: RPI_PROVIDER,
          providerSession: sessionEntity,
        });
      });

      const updateProviderThread = Effect.fnUntraced(function* (
        patch: Partial<OrchestrationV2ProviderThread>,
      ) {
        if (providerThread === null) return;
        const updatedAt = yield* DateTime.now;
        providerThread = { ...providerThread, ...patch, updatedAt };
        yield* emit({
          type: "provider_thread.updated",
          driver: RPI_PROVIDER,
          providerThread,
        });
      });

      const itemOrdinal = (turn: ActiveRpiTurn, nativeItemId: string): number => {
        const existing = turn.itemOrdinals.get(nativeItemId);
        if (existing !== undefined) return existing;
        const ordinal = turn.nextItemOrdinal++;
        turn.itemOrdinals.set(nativeItemId, ordinal);
        return ordinal;
      };

      const baseItemFields = (
        turn: ActiveRpiTurn,
        nativeItemId: string,
        startedAt: DateTime.Utc,
        updatedAt: DateTime.Utc,
      ) => ({
        id: idAllocator.derive.turnItemFromProviderItem({
          driver: RPI_PROVIDER,
          nativeItemId,
        }),
        threadId: turn.turnInput.threadId,
        runId: turn.turnInput.runId,
        nodeId: idAllocator.derive.nodeFromProviderItem({
          driver: RPI_PROVIDER,
          nativeItemId,
        }),
        providerThreadId: turn.turnInput.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: providerRef(nativeItemId),
        parentItemId: null,
        ordinal: itemOrdinal(turn, nativeItemId),
        startedAt,
        updatedAt,
      });

      const emitItemNode = (
        turn: ActiveRpiTurn,
        nativeItemId: string,
        kind: OrchestrationV2ExecutionNode["kind"],
        status: OrchestrationV2ExecutionNode["status"],
        startedAt: DateTime.Utc,
        completedAt: DateTime.Utc | null,
      ) =>
        emit({
          type: "node.updated",
          driver: RPI_PROVIDER,
          node: {
            id: idAllocator.derive.nodeFromProviderItem({
              driver: RPI_PROVIDER,
              nativeItemId,
            }),
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            parentNodeId: turn.turnInput.rootNodeId,
            rootNodeId: turn.turnInput.rootNodeId,
            kind,
            status,
            countsForRun: false,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: providerRef(nativeItemId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          },
        });

      const emitStreamItem = Effect.fnUntraced(function* (
        turn: ActiveRpiTurn,
        item: StreamItemState,
        streaming: boolean,
      ) {
        const emittedAt = yield* DateTime.now;
        const base = baseItemFields(turn, item.nativeItemId, item.startedAt, emittedAt);
        yield* emitItemNode(
          turn,
          item.nativeItemId,
          item.kind,
          streaming ? "running" : "completed",
          item.startedAt,
          streaming ? null : emittedAt,
        );
        if (item.kind === "assistant_message") {
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: RPI_PROVIDER,
            nativeItemId: item.nativeItemId,
          });
          yield* emit({
            type: "turn_item.updated",
            driver: RPI_PROVIDER,
            turnItem: {
              ...base,
              status: streaming ? "running" : "completed",
              title: null,
              completedAt: streaming ? null : emittedAt,
              type: "assistant_message",
              messageId,
              text: item.text,
              streaming,
            },
          });
          const message: OrchestrationV2ConversationMessage = {
            id: messageId,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            nodeId: idAllocator.derive.nodeFromProviderItem({
              driver: RPI_PROVIDER,
              nativeItemId: item.nativeItemId,
            }),
            role: "assistant",
            text: item.text,
            attachments: [],
            streaming,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: item.startedAt,
            updatedAt: emittedAt,
          };
          const existingIndex = transcriptMessages.findIndex((entry) => entry.id === messageId);
          if (existingIndex >= 0) {
            transcriptMessages[existingIndex] = message;
          } else {
            transcriptMessages.push(message);
          }
          yield* emit({
            type: "message.updated",
            driver: RPI_PROVIDER,
            message,
          });
          return;
        }

        yield* emit({
          type: "turn_item.updated",
          driver: RPI_PROVIDER,
          turnItem: {
            ...base,
            status: streaming ? "running" : "completed",
            title: null,
            completedAt: streaming ? null : emittedAt,
            type: "reasoning",
            text: item.text,
            streaming,
          },
        });
      });

      const closeOpenStreamItems = Effect.fnUntraced(function* (turn: ActiveRpiTurn) {
        if (turn.openReasoningItem !== null && !turn.openReasoningItem.completed) {
          turn.openReasoningItem.completed = true;
          yield* emitStreamItem(turn, turn.openReasoningItem, false);
          turn.openReasoningItem = null;
        }
        if (turn.openAssistantItem !== null && !turn.openAssistantItem.completed) {
          turn.openAssistantItem.completed = true;
          yield* emitStreamItem(turn, turn.openAssistantItem, false);
          turn.openAssistantItem = null;
        }
      });

      const cancelPendingApprovals = Effect.fnUntraced(function* (resolvedAt: DateTime.Utc) {
        const entries = [...pendingApprovals.values()];
        pendingApprovals.clear();
        for (const pending of entries) {
          pending.runtimeRequest = {
            ...pending.runtimeRequest,
            status: "cancelled",
            resolvedAt,
          };
          yield* emit({
            type: "runtime_request.updated",
            driver: RPI_PROVIDER,
            threadId: pending.node.threadId,
            runtimeRequest: pending.runtimeRequest,
          });
          yield* emit({
            type: "node.updated",
            driver: RPI_PROVIDER,
            node: { ...pending.node, status: "cancelled", completedAt: resolvedAt },
          });
          yield* emit({
            type: "turn_item.updated",
            driver: RPI_PROVIDER,
            turnItem: {
              ...pending.turnItem,
              status: "cancelled",
              completedAt: resolvedAt,
              updatedAt: resolvedAt,
            },
          });
        }
      });

      const settleTurn = Effect.fnUntraced(function* (
        turn: ActiveRpiTurn,
        status: "completed" | "interrupted" | "failed",
        options?: {
          readonly errorMessage?: string | undefined;
          readonly tokenUsage?: OrchestrationV2ProviderTurnTokenUsage | undefined;
          readonly turnTokenUsage?: TurnTokenUsage | undefined;
          readonly contextUsage?: ThreadTokenUsageSnapshot | undefined;
        },
      ) {
        if (turn.settled) return;
        turn.settled = true;
        yield* closeOpenStreamItems(turn);
        const completedAt = yield* DateTime.now;
        if (status !== "completed") {
          yield* cancelPendingApprovals(completedAt);
        }
        turn.providerTurn = {
          ...turn.providerTurn,
          status,
          completedAt,
          ...(options?.tokenUsage ? { tokenUsage: options.tokenUsage } : {}),
          ...(options?.turnTokenUsage ? { turnTokenUsage: options.turnTokenUsage } : {}),
        };
        yield* emit({
          type: "provider_turn.updated",
          driver: RPI_PROVIDER,
          threadId: turn.turnInput.threadId,
          providerTurn: turn.providerTurn,
        });
        if (activeTurn === turn) {
          activeTurn = null;
        }
        yield* updateProviderThread({
          status: "idle",
          ...(options?.contextUsage ? { contextUsage: options.contextUsage } : {}),
        });
        yield* updateProviderSession("ready");

        if (status === "failed") {
          const failure = makeProviderFailure({
            message: nonEmptyTrimmed(options?.errorMessage) ?? "rpi turn failed.",
            class: "provider_error",
            retryable: false,
          });
          const failureItemId = `terminal-failure:${turn.providerTurn.id}`;
          yield* emit({
            type: "turn_item.updated",
            driver: RPI_PROVIDER,
            turnItem: makeProviderFailureTurnItem({
              driver: RPI_PROVIDER,
              threadId: turn.turnInput.threadId,
              runId: turn.turnInput.runId,
              nodeId: turn.turnInput.rootNodeId,
              providerThreadId: turn.turnInput.providerThread.id,
              providerTurnId: turn.providerTurn.id,
              itemOrdinal: itemOrdinal(turn, failureItemId),
              failure,
              occurredAt: completedAt,
            }),
          });
          yield* emit({
            type: "turn.terminal",
            driver: RPI_PROVIDER,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            failureItemOrdinal: itemOrdinal(turn, failureItemId),
            status: "failed",
            failure,
            threadDisposition: "reusable",
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: RPI_PROVIDER,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          });
        }
      });

      const handleEvent = Effect.fnUntraced(function* (notification: RpiEventNotification) {
        const turn = activeTurn;
        if (turn === null) return;
        const payload = notification.payload;

        switch (notification.type) {
          case "turn.started":
            return;

          case "reasoning.delta": {
            const delta = rpiRecordString(payload, "delta");
            if (!delta) return;
            if (turn.openReasoningItem === null || turn.openReasoningItem.completed) {
              const startedAt = yield* DateTime.now;
              turn.openReasoningItem = {
                nativeItemId: `${turn.providerTurn.id}:m${turn.messageOrdinal}:reasoning`,
                kind: "reasoning",
                text: "",
                completed: false,
                startedAt,
              };
            }
            turn.openReasoningItem.text += delta;
            yield* emitStreamItem(turn, turn.openReasoningItem, true);
            return;
          }

          case "text.delta": {
            const delta = rpiRecordString(payload, "delta");
            if (!delta) return;
            if (turn.openAssistantItem === null || turn.openAssistantItem.completed) {
              const startedAt = yield* DateTime.now;
              turn.openAssistantItem = {
                nativeItemId: `${turn.providerTurn.id}:m${turn.messageOrdinal}:assistant`,
                kind: "assistant_message",
                text: "",
                completed: false,
                startedAt,
              };
            }
            turn.openAssistantItem.text += delta;
            yield* emitStreamItem(turn, turn.openAssistantItem, true);
            return;
          }

          case "assistant.messageEnded": {
            yield* closeOpenStreamItems(turn);
            turn.messageOrdinal += 1;
            return;
          }

          case "tool.started": {
            yield* closeOpenStreamItems(turn);
            const toolName = nonEmptyTrimmed(rpiRecordString(payload, "name")) ?? "tool";
            const callId =
              nonEmptyTrimmed(rpiRecordString(payload, "callId")) ??
              `${turn.providerTurn.id}:tool-${++turn.fallbackToolSeq}`;
            const args = rpiRecordField(payload, "input");
            turn.toolArgs.set(callId, args);
            const startedAt = yield* DateTime.now;
            turn.toolStartedAt.set(callId, startedAt);
            yield* emitItemNode(turn, callId, "tool_call", "running", startedAt, null);
            const shared = {
              ...baseItemFields(turn, callId, startedAt, startedAt),
              status: "running" as const,
              completedAt: null,
              title: toolName,
            };

            if (toolName === "bash") {
              yield* emit({
                type: "turn_item.updated",
                driver: RPI_PROVIDER,
                turnItem: {
                  ...shared,
                  type: "command_execution",
                  input: rpiRecordString(args, "command") ?? "",
                },
              });
              return;
            }
            if (toolName === "write" || toolName === "edit") {
              const fileName = nonEmptyTrimmed(rpiRecordString(args, "path"));
              if (fileName !== undefined) {
                const newStr = toolName === "write" ? rpiRecordString(args, "content") : undefined;
                yield* emit({
                  type: "turn_item.updated",
                  driver: RPI_PROVIDER,
                  turnItem: {
                    ...shared,
                    type: "file_change",
                    fileName,
                    ...(newStr === undefined ? {} : { newStr }),
                  },
                });
                return;
              }
            }
            yield* emit({
              type: "turn_item.updated",
              driver: RPI_PROVIDER,
              turnItem: {
                ...shared,
                type: "dynamic_tool",
                toolName,
                input: args ?? {},
              },
            });
            return;
          }

          case "tool.completed": {
            const toolName = nonEmptyTrimmed(rpiRecordString(payload, "name")) ?? "tool";
            const callId =
              nonEmptyTrimmed(rpiRecordString(payload, "callId")) ??
              `${turn.providerTurn.id}:tool-${turn.fallbackToolSeq || 1}`;
            const isError = payload["isError"] === true;
            const status = isError ? (turn.interrupted ? "interrupted" : "failed") : "completed";
            const emittedAt = yield* DateTime.now;
            const startedAt = turn.toolStartedAt.get(callId) ?? emittedAt;
            const args = turn.toolArgs.get(callId);
            const output = rpiRecordString(payload, "output");
            const diffStr = nonEmptyTrimmed(rpiRecordString(payload, "diff"));
            yield* emitItemNode(turn, callId, "tool_call", status, startedAt, emittedAt);
            const shared = {
              ...baseItemFields(turn, callId, startedAt, emittedAt),
              status,
              completedAt: emittedAt,
              title: toolName,
            } as const;

            if (toolName === "bash") {
              yield* emit({
                type: "turn_item.updated",
                driver: RPI_PROVIDER,
                turnItem: {
                  ...shared,
                  type: "command_execution",
                  input: rpiRecordString(args, "command") ?? "",
                  ...(output && output.length > 0 ? { output } : {}),
                  ...(isError ? { outputIndicatesFailure: true } : {}),
                },
              });
              return;
            }
            if (toolName === "write" || toolName === "edit") {
              const fileName = nonEmptyTrimmed(rpiRecordString(args, "path"));
              if (fileName !== undefined) {
                const newStr = toolName === "write" ? rpiRecordString(args, "content") : undefined;
                yield* emit({
                  type: "turn_item.updated",
                  driver: RPI_PROVIDER,
                  turnItem: {
                    ...shared,
                    type: "file_change",
                    fileName,
                    ...(diffStr === undefined ? {} : { diffStr }),
                    ...(newStr === undefined ? {} : { newStr }),
                  },
                });
                return;
              }
            }
            yield* emit({
              type: "turn_item.updated",
              driver: RPI_PROVIDER,
              turnItem: {
                ...shared,
                type: "dynamic_tool",
                toolName,
                input: args ?? {},
                ...(output && output.length > 0 ? { output } : {}),
              },
            });
            return;
          }

          case "tool.approvalRequested": {
            const nativeRequestId = nonEmptyTrimmed(rpiRecordString(payload, "requestId"));
            if (!nativeRequestId) return;
            const toolName = nonEmptyTrimmed(rpiRecordString(payload, "tool")) ?? "tool";
            const summary = nonEmptyTrimmed(rpiRecordString(payload, "summary"));
            const requestKind = rpiApprovalRequestKind(toolName);
            const createdAt = yield* DateTime.now;
            const requestId = yield* idAllocator.allocate.runtimeRequest({
              driver: RPI_PROVIDER,
              providerTurnId: turn.providerTurn.id,
              nativeRequestId,
            });
            const nodeId = idAllocator.derive.approvalNode({ requestId });
            const runtimeRequest: OrchestrationV2RuntimeRequest = {
              id: requestId,
              nodeId,
              providerTurnId: turn.providerTurn.id,
              nativeRequestRef: providerRef(nativeRequestId),
              kind: requestKind,
              status: "pending",
              responseCapability: { type: "live", providerSessionId: input.providerSessionId },
              createdAt,
              resolvedAt: null,
            };
            const node: OrchestrationV2ExecutionNode = {
              id: nodeId,
              threadId: turn.turnInput.threadId,
              runId: turn.turnInput.runId,
              parentNodeId: turn.turnInput.rootNodeId,
              rootNodeId: turn.turnInput.rootNodeId,
              kind: "approval_request",
              status: "waiting",
              countsForRun: false,
              providerThreadId: turn.turnInput.providerThread.id,
              providerTurnId: turn.providerTurn.id,
              nativeItemRef: providerRef(nativeRequestId),
              runtimeRequestId: requestId,
              checkpointScopeId: null,
              startedAt: createdAt,
              completedAt: null,
            };
            const turnItem: OrchestrationV2TurnItem = {
              id: idAllocator.derive.approvalTurnItem({ requestId }),
              threadId: turn.turnInput.threadId,
              runId: turn.turnInput.runId,
              nodeId,
              providerThreadId: turn.turnInput.providerThread.id,
              providerTurnId: turn.providerTurn.id,
              nativeItemRef: providerRef(nativeRequestId),
              parentItemId: null,
              ordinal: itemOrdinal(turn, nativeRequestId),
              status: "waiting",
              title: `Allow ${toolName}?`,
              startedAt: createdAt,
              completedAt: null,
              updatedAt: createdAt,
              type: "approval_request",
              requestId,
              requestKind,
              ...(summary ? { prompt: summary } : {}),
            };
            pendingApprovals.set(String(requestId), {
              nativeRequestId,
              requestKind,
              runtimeRequest,
              node,
              turnItem,
            });
            yield* emit({
              type: "runtime_request.updated",
              driver: RPI_PROVIDER,
              threadId: turn.turnInput.threadId,
              runtimeRequest,
            });
            yield* emit({ type: "node.updated", driver: RPI_PROVIDER, node });
            yield* emit({ type: "turn_item.updated", driver: RPI_PROVIDER, turnItem });
            return;
          }

          case "notice": {
            const message = nonEmptyTrimmed(rpiRecordString(payload, "message"));
            if (!message) return;
            const emittedAt = yield* DateTime.now;
            const nativeItemId = `notice:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;
            yield* emitItemNode(turn, nativeItemId, "system", "completed", emittedAt, emittedAt);
            yield* emit({
              type: "turn_item.updated",
              driver: RPI_PROVIDER,
              turnItem: {
                ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
                status: "completed",
                completedAt: emittedAt,
                title: message,
                type: "system_notice",
                message,
                level: "warning",
              },
            });
            return;
          }

          case "turn.completed": {
            const rawState = rpiRecordString(payload, "state") ?? "completed";
            const status: "completed" | "interrupted" | "failed" =
              rawState === "failed"
                ? "failed"
                : rawState === "interrupted" || rawState === "cancelled"
                  ? "interrupted"
                  : "completed";
            const reason = nonEmptyTrimmed(rpiRecordString(payload, "reason"));
            const usage = rpiRecordField(payload, "usage");
            const inputTokens = Predicate.isObject(usage)
              ? toNonNegativeInt(usage["input_tokens"])
              : undefined;
            const outputTokens = Predicate.isObject(usage)
              ? toNonNegativeInt(usage["output_tokens"])
              : undefined;
            const contextWindow = toPositiveInt(rpiRecordNumber(payload, "contextWindow"));

            let tokenUsage: OrchestrationV2ProviderTurnTokenUsage | undefined;
            let turnTokenUsage: TurnTokenUsage | undefined;
            let contextUsage: ThreadTokenUsageSnapshot | undefined;
            if (inputTokens !== undefined && outputTokens !== undefined) {
              const updatedAt = DateTime.formatIso(yield* DateTime.now);
              tokenUsage = {
                usedTokens: inputTokens + outputTokens,
                ...(contextWindow === undefined ? {} : { maxTokens: contextWindow }),
                inputTokens,
                outputTokens,
                updatedAt,
              };
              contextUsage = {
                usedTokens: inputTokens + outputTokens,
                ...(contextWindow === undefined ? {} : { maxTokens: contextWindow }),
                inputTokens,
                outputTokens,
                lastInputTokens: inputTokens,
                lastOutputTokens: outputTokens,
              };
              turnTokenUsage = {
                usageScope: "main_agent",
                usageStatus: "complete",
                inputTokens,
                outputTokens,
                hasSubagents: false,
              };
            }

            yield* settleTurn(turn, status, {
              errorMessage: reason,
              tokenUsage,
              turnTokenUsage,
              contextUsage,
            });
          }
        }
      });

      const attachEventPump = (conn: RpiRpcConnection) =>
        Stream.fromQueue(conn.events).pipe(
          Stream.runForEach((notification) =>
            sessionEventPermit.withPermits(1)(handleEvent(notification)),
          ),
          Effect.catchCause((cause) =>
            closed
              ? Effect.void
              : sessionEventPermit.withPermits(1)(
                  Effect.gen(function* () {
                    const squashed = Cause.squash(cause);
                    const message = squashed instanceof Error ? squashed.message : String(squashed);
                    if (activeTurn !== null) {
                      yield* settleTurn(activeTurn, "failed", { errorMessage: message });
                    }
                    yield* updateProviderSession("error", message);
                  }),
                ),
          ),
          Effect.forkIn(scope),
        );

      yield* attachEventPump(connection);

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closed = true;
          yield* connection.terminate;
          yield* Queue.end(events).pipe(Effect.ignore);
        }),
      );

      const ensureOrResumeThread = Effect.fnUntraced(function* (
        threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      ) {
        if (activeTurn !== null) {
          return yield* protocolError("Cannot switch rpi threads while a turn is active");
        }
        const existing = threadInput.existingProviderThread;
        const resumeId =
          threadInput.forceNewNativeThread === true
            ? undefined
            : existing?.nativeThreadRef?.nativeId;

        if (rpiSessionId !== null && (resumeId === undefined || resumeId !== rpiSessionId)) {
          yield* connection
            .request("session/stop", { sessionId: rpiSessionId })
            .pipe(Effect.ignore);
          yield* Scope.close(started.scope, Exit.void).pipe(Effect.ignore);
          started = yield* startConnection().pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );
          connection = started.connection;
          yield* attachEventPump(connection);
          rpiSessionId = null;
        }

        if (rpiSessionId === null) {
          const selectedModel =
            threadInput.modelSelection.instanceId === options.instanceId
              ? nonEmptyTrimmed(threadInput.modelSelection.model)
              : undefined;
          const systemInstructions = buildRuntimeInstructions({
            harness: "rpi",
            model: selectedModel ?? nonEmptyTrimmed(options.settings.model),
            runtimePolicy: threadInput.runtimePolicy,
          });
          const result = yield* connection.request("session/start", {
            approvalMode: resolveApprovalMode(threadInput.runtimePolicy),
            allowShell: options.settings.allowShell,
            systemInstructions,
            ...(resumeId ? { resumeSessionId: resumeId } : {}),
            ...(selectedModel && selectedModel !== "default" ? { model: selectedModel } : {}),
          });
          const nextId = nonEmptyTrimmed(rpiRecordString(result, "sessionId"));
          if (!nextId) {
            return yield* protocolError("rpi session/start did not return a sessionId", result);
          }
          rpiSessionId = nextId;
        }

        const createdAt = yield* DateTime.now;
        const nextThread: OrchestrationV2ProviderThread =
          existing !== undefined
            ? {
                ...existing,
                providerSessionId: input.providerSessionId,
                nativeThreadRef: providerRef(rpiSessionId),
                status: "idle",
                updatedAt: createdAt,
              }
            : {
                id: idAllocator.derive.providerThread({
                  driver: RPI_PROVIDER,
                  nativeThreadId: rpiSessionId,
                }),
                driver: RPI_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: providerRef(rpiSessionId),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                createdAt,
                updatedAt: createdAt,
              };
        providerThread = nextThread;
        yield* emit({
          type: "provider_thread.updated",
          driver: RPI_PROVIDER,
          providerThread: nextThread,
        });
        return nextThread;
      });

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: RPI_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: sessionEntity,
        canResumeAfterRestart: true,
        events: Stream.fromQueue(events),
        ensureThread: (threadInput) =>
          ensureOrResumeThread(threadInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: RPI_PROVIDER,
                  threadId: threadInput.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (threadInput) =>
          ensureOrResumeThread({
            threadId:
              threadInput.threadId ?? threadInput.providerThread.appThreadId ?? input.threadId,
            modelSelection: threadInput.modelSelection ?? input.modelSelection,
            runtimePolicy: threadInput.runtimePolicy ?? input.runtimePolicy,
            existingProviderThread: threadInput.providerThread,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: RPI_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: threadInput.providerThread.id,
                  cause,
                }),
            ),
          ),
        startTurn: Effect.fn("RpiAdapterV2.startTurn")(
          function* (turnInput) {
            if (activeTurn !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: RPI_PROVIDER,
                detail: `rpi provider thread ${turnInput.providerThread.id} already has an active turn`,
                reason: "previous_turn_active",
              });
            }
            const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId;
            if (rpiSessionId === null || nativeThreadId !== rpiSessionId) {
              return yield* protocolError("rpi turn requested for an unattached session");
            }
            const prompt = nonEmptyTrimmed(turnInput.message.text);
            if (!prompt) {
              return yield* protocolError("rpi requires a non-empty prompt");
            }

            const selectedModel =
              turnInput.modelSelection.instanceId === options.instanceId
                ? nonEmptyTrimmed(turnInput.modelSelection.model)
                : undefined;

            const startedAt = yield* DateTime.now;
            const nativeTurnId = `${turnInput.providerThread.id}:attempt:${turnInput.attemptId}`;
            const providerTurn: OrchestrationV2ProviderTurn = {
              id: idAllocator.derive.providerTurn({
                driver: RPI_PROVIDER,
                nativeTurnId,
              }),
              providerThreadId: turnInput.providerThread.id,
              nodeId: turnInput.rootNodeId,
              runAttemptId: turnInput.attemptId,
              nativeTurnRef: providerRef(nativeTurnId, "weak"),
              ...(turnInput.providerThread.nativeThreadRef === null
                ? {}
                : { nativeThreadRef: turnInput.providerThread.nativeThreadRef }),
              ordinal: turnInput.providerTurnOrdinal,
              status: "running",
              startedAt,
              completedAt: null,
              ...(selectedModel && selectedModel !== "default" ? { model: selectedModel } : {}),
            };
            const turn: ActiveRpiTurn = {
              turnInput,
              providerTurn,
              startedAt,
              itemOrdinals: new Map(),
              nextItemOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
              messageOrdinal: 0,
              openAssistantItem: null,
              openReasoningItem: null,
              toolArgs: new Map(),
              toolStartedAt: new Map(),
              fallbackToolSeq: 0,
              interrupted: false,
              settled: false,
            };
            activeTurn = turn;
            if (selectedModel && selectedModel !== "default") {
              sessionEntity = { ...sessionEntity, model: selectedModel };
            }
            yield* updateProviderSession("running");
            yield* updateProviderThread({ status: "active" });
            yield* emit({
              type: "provider_turn.updated",
              driver: RPI_PROVIDER,
              threadId: turnInput.threadId,
              providerTurn,
            });

            yield* connection
              .request("turn/start", {
                sessionId: rpiSessionId,
                turnId: providerTurn.id,
                input: prompt,
                ...(selectedModel && selectedModel !== "default" ? { model: selectedModel } : {}),
              })
              .pipe(
                Effect.catch((cause) =>
                  sessionEventPermit.withPermits(1)(
                    settleTurn(turn, "failed", {
                      errorMessage: cause instanceof Error ? cause.message : String(cause),
                    }).pipe(Effect.andThen(Effect.fail(cause))),
                  ),
                ),
              );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: RPI_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            ),
        ),
        steerTurn: (steerInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver: RPI_PROVIDER,
              providerThreadId: steerInput.providerThread.id,
            }),
          ),
        interruptTurn: Effect.fn("RpiAdapterV2.interruptTurn")(
          function* (interruptInput) {
            const turn = activeTurn;
            if (turn === null || turn.providerTurn.id !== interruptInput.providerTurnId) {
              return;
            }
            turn.interrupted = true;
            if (rpiSessionId !== null) {
              yield* connection.request("turn/interrupt", {
                sessionId: rpiSessionId,
                turnId: interruptInput.providerTurnId,
              });
            }
            yield* sessionEventPermit.withPermits(1)(cancelPendingApprovals(yield* DateTime.now));
          },
          (effect, interruptInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: RPI_PROVIDER,
                    providerThreadId: interruptInput.providerThread.id,
                    providerTurnId: interruptInput.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        respondToRuntimeRequest: Effect.fn("RpiAdapterV2.respondToRuntimeRequest")(
          function* (requestInput) {
            const pending = pendingApprovals.get(String(requestInput.requestId));
            if (pending === undefined) {
              return yield* protocolError(
                `No pending rpi approval request ${requestInput.requestId}`,
              );
            }
            if (rpiSessionId === null) {
              return yield* protocolError("rpi session is not attached");
            }
            const decision: ProviderApprovalDecision = requestInput.decision ?? "cancel";
            yield* connection.request("approval/respond", {
              sessionId: rpiSessionId,
              requestId: pending.nativeRequestId,
              decision,
            });
            pendingApprovals.delete(String(requestInput.requestId));
            const resolvedAt = yield* DateTime.now;
            pending.runtimeRequest = {
              ...pending.runtimeRequest,
              status: "resolved",
              resolvedAt,
              decision,
            };
            yield* emit({
              type: "runtime_request.updated",
              driver: RPI_PROVIDER,
              threadId: pending.node.threadId,
              runtimeRequest: pending.runtimeRequest,
            });
            yield* emit({
              type: "node.updated",
              driver: RPI_PROVIDER,
              node: { ...pending.node, status: "completed", completedAt: resolvedAt },
            });
            yield* emit({
              type: "turn_item.updated",
              driver: RPI_PROVIDER,
              turnItem: {
                ...pending.turnItem,
                status: "completed",
                completedAt: resolvedAt,
                updatedAt: resolvedAt,
              },
            });
          },
          (effect, requestInput) =>
            effect.pipe(
              sessionEventPermit.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: RPI_PROVIDER,
                    requestId: requestInput.requestId,
                    cause,
                  }),
              ),
            ),
        ),
        readThreadSnapshot: (snapshotInput) => {
          if (providerThread === null || providerThread.id !== snapshotInput.providerThread.id) {
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                driver: RPI_PROVIDER,
                providerThreadId: snapshotInput.providerThread.id,
              }),
            );
          }
          return Effect.succeed({
            providerThread,
            messages: [...transcriptMessages],
            runtimeRequests: [...pendingApprovals.values()].map((entry) => entry.runtimeRequest),
          });
        },
        rollbackThread: (rollbackInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: RPI_PROVIDER,
              providerThreadId: rollbackInput.providerThread.id,
            }),
          ),
        forkThread: (forkInput) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: RPI_PROVIDER,
              providerThreadId: forkInput.sourceProviderThread.id,
            }),
          ),
      };

      return runtime;
    }),
  });
});

export type RpiAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | IdAllocator.IdAllocatorV2
  | ProviderHost.ProviderHost;

export const RpiAdapterV2Driver: ProviderAdapterDriver<RpiSettings, RpiAdapterV2DriverEnv> = {
  driverKind: RPI_PROVIDER,
  configSchema: RpiSettings,
  defaultConfig: (): RpiSettings => DEFAULT_RPI_SETTINGS,
  create: Effect.fn("RpiAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<RpiSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      return yield* makeRpiAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: RPI_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create rpi adapter.",
              cause,
            }),
        ),
      ),
  ),
};
