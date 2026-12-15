import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { RpiSettings } from "../settings.ts";
import { makeRpiAdapterV2, RPI_PROVIDER } from "./adapter.ts";

const RPI_INSTANCE_ID = ProviderInstanceId.make("rpi-test");
const THREAD_ID = ThreadId.make("thread:test:rpi");
const decodeRpiSettings = Schema.decodeSync(RpiSettings);
const encodeText = (text: string): Uint8Array => new TextEncoder().encode(text);

const layerTest = Layer.mergeAll(
  IdAllocator.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
  Layer.succeed(HostProcess.Environment, {}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const runtimePolicy = (runtimeMode: "approval-required" | "full-access" = "approval-required") =>
  ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: null,
  });

const modelSelection = (model: string): ModelSelection => ({
  instanceId: RPI_INSTANCE_ID,
  model,
});

interface RpcRequestRecord {
  readonly id?: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

const makeFakeRpi = Effect.fnUntraced(function* () {
  const stdout = yield* Queue.unbounded<Uint8Array>();
  const requests = yield* Queue.unbounded<RpcRequestRecord>();
  const allRequests: Array<RpcRequestRecord> = [];
  let sessionSeq = 0;
  let stdinBuffer = "";

  const emitJson = (payload: Record<string, unknown>) =>
    Queue.offer(stdout, encodeText(`${JSON.stringify(payload)}\n`)).pipe(Effect.asVoid);

  const emitNotification = (
    sessionId: string,
    turnId: string,
    type: string,
    payload: Record<string, unknown>,
  ) =>
    emitJson({
      jsonrpc: "2.0",
      method: "event",
      params: { sessionId, turnId, type, payload },
    });

  const handleStdin = Sink.forEach((chunk: Uint8Array) =>
    Effect.gen(function* () {
      stdinBuffer += new TextDecoder().decode(chunk);
      const lines = stdinBuffer.split("\n");
      stdinBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const req = JSON.parse(trimmed) as RpcRequestRecord;
        allRequests.push(req);
        yield* Queue.offer(requests, req);
        if (typeof req.id !== "number") continue;

        switch (req.method) {
          case "initialize":
            yield* emitJson({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                serverInfo: { name: "rpi", version: "0.2.0" },
                provider: "openai",
                model: "gpt-4o-mini",
                hasApiKey: true,
              },
            });
            break;
          case "session/start": {
            const resumeId = req.params?.["resumeSessionId"];
            const sessionId =
              typeof resumeId === "string" && resumeId.length > 0
                ? resumeId
                : `rpi-sess-${++sessionSeq}`;
            yield* emitJson({
              jsonrpc: "2.0",
              id: req.id,
              result: { sessionId, resumed: typeof resumeId === "string" },
            });
            break;
          }
          case "session/stop":
            yield* emitJson({ jsonrpc: "2.0", id: req.id, result: { stopped: true } });
            break;
          case "turn/start":
            yield* emitJson({
              jsonrpc: "2.0",
              id: req.id,
              result: { accepted: true, turnId: req.params?.["turnId"] },
            });
            break;
          case "approval/respond":
            yield* emitJson({ jsonrpc: "2.0", id: req.id, result: { accepted: true } });
            break;
          case "turn/interrupt":
            yield* emitJson({ jsonrpc: "2.0", id: req.id, result: { interrupted: true } });
            break;
          default:
            yield* emitJson({ jsonrpc: "2.0", id: req.id, result: {} });
        }
      }
    }),
  );

  const spawner = ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(101),
        exitCode: Effect.never,
        exitStatus: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: handleStdin,
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  );

  const takeRequest = (method: string) =>
    Effect.gen(function* () {
      while (true) {
        const req = yield* Queue.take(requests);
        if (req.method === method) return req;
      }
    });

  return { spawner, emitNotification, takeRequest, allRequests: () => allRequests };
});

const openTestSession = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  model = "gpt-4o-mini",
) {
  const adapter = yield* makeRpiAdapterV2({
    instanceId: RPI_INSTANCE_ID,
    settings: decodeRpiSettings({ enabled: true, binaryPath: "rpi", model }),
    environment: {},
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

  const runtime = yield* adapter.openSession({
    providerSessionId: ProviderSessionId.make("provider-session:test:rpi"),
    threadId: THREAD_ID,
    modelSelection: modelSelection(model),
    runtimePolicy: runtimePolicy(),
  });

  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
    Effect.forkScoped,
  );

  const takeEvent = (predicate: (event: ProviderAdapter.ProviderAdapterEvent) => boolean) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(emitted);
        if (predicate(event)) return event;
      }
    });

  return { runtime, takeEvent };
});

const makeAppThread = Effect.fnUntraced(function* (
  model: string,
): Effect.fn.Return<OrchestrationV2AppThread> {
  const now = yield* DateTime.now;
  return {
    createdBy: "user",
    creationSource: "web",
    id: THREAD_ID,
    projectId: "project:fixture:rpi" as OrchestrationV2AppThread["projectId"],
    title: "RPI test thread",
    providerInstanceId: RPI_INSTANCE_ID,
    modelSelection: modelSelection(model),
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
});

const startTurn = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
  providerThread: OrchestrationV2ProviderThread,
  text: string,
  model = "gpt-4o-mini",
  runOrdinal = 1,
) {
  const appThread = yield* makeAppThread(model);
  const runId = RunId.make(`run:${THREAD_ID}:${runOrdinal}`);
  yield* runtime.startTurn({
    appThread,
    threadId: THREAD_ID,
    runId,
    runOrdinal,
    providerTurnOrdinal: runOrdinal,
    attemptId: RunAttemptId.make(`run-attempt:${runId}:1`),
    rootNodeId: NodeId.make(`node:${runId}:root`),
    providerThread,
    message: {
      messageId: `message:${THREAD_ID}:${runOrdinal}` as never,
      text,
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    },
    modelSelection: modelSelection(model),
    runtimePolicy: runtimePolicy(),
  });
});

describe("RpiAdapterV2", () => {
  it.effect(
    "streams reasoning, text, tool lifecycle, approval resolution, and terminal usage",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeRpi();
        const { runtime, takeEvent } = yield* openTestSession(fake.spawner);

        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("gpt-4o-mini"),
          runtimePolicy: runtimePolicy("approval-required"),
        });
        const startReq = yield* fake.takeRequest("session/start");
        expect(startReq.params?.["approvalMode"]).toBe("ask");
        expect(providerThread.nativeThreadRef?.nativeId).toBe("rpi-sess-1");

        yield* startTurn(runtime, providerThread, "Write hello.txt", "gpt-4.1");
        const turnReq = yield* fake.takeRequest("turn/start");
        expect(turnReq.params?.["model"]).toBe("gpt-4.1");
        const turnId = String(turnReq.params?.["turnId"]);

        yield* fake.emitNotification("rpi-sess-1", turnId, "turn.started", {});
        yield* fake.emitNotification("rpi-sess-1", turnId, "reasoning.delta", {
          delta: "Checking workspace...",
        });
        yield* fake.emitNotification("rpi-sess-1", turnId, "tool.started", {
          callId: "call-1",
          name: "write",
          input: { path: "hello.txt", content: "hi" },
        });

        const startedTool = yield* takeEvent(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "file_change" &&
            event.turnItem.status === "running",
        );
        if (
          startedTool.type !== "turn_item.updated" ||
          startedTool.turnItem.type !== "file_change"
        ) {
          throw new Error("Expected running file_change turnItem");
        }
        expect(startedTool.turnItem.fileName).toBe("hello.txt");

        yield* fake.emitNotification("rpi-sess-1", turnId, "tool.approvalRequested", {
          requestId: "apr-1",
          callId: "call-1",
          tool: "write",
          summary: "Write hello.txt",
        });

        const approvalEvent = yield* takeEvent((event) => event.type === "runtime_request.updated");
        if (approvalEvent.type !== "runtime_request.updated") {
          throw new Error("Expected runtime_request.updated");
        }
        expect(approvalEvent.runtimeRequest.status).toBe("pending");
        expect(approvalEvent.runtimeRequest.kind).toBe("file-change");

        yield* runtime.respondToRuntimeRequest({
          requestId: approvalEvent.runtimeRequest.id,
          decision: "accept",
        });
        const approvalReq = yield* fake.takeRequest("approval/respond");
        expect(approvalReq.params).toEqual({
          sessionId: "rpi-sess-1",
          requestId: "apr-1",
          decision: "accept",
        });

        yield* fake.emitNotification("rpi-sess-1", turnId, "tool.completed", {
          callId: "call-1",
          name: "write",
          output: "ok",
          isError: false,
        });
        yield* fake.emitNotification("rpi-sess-1", turnId, "text.delta", { delta: "Done." });
        yield* fake.emitNotification("rpi-sess-1", turnId, "assistant.messageEnded", {});
        yield* fake.emitNotification("rpi-sess-1", turnId, "turn.completed", {
          state: "completed",
          usage: { input_tokens: 120, output_tokens: 30 },
          contextWindow: 128000,
        });

        const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
        if (terminal.type !== "turn.terminal") {
          throw new Error("Expected turn.terminal");
        }
        expect(terminal.status).toBe("completed");

        const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
        expect(snapshot.messages.some((m) => m.role === "assistant" && m.text === "Done.")).toBe(
          true,
        );
        expect(snapshot.providerThread.contextUsage?.usedTokens).toBe(150);
        expect(snapshot.providerThread.contextUsage?.maxTokens).toBe(128000);
        expect(RPI_PROVIDER).toBe("rpi");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("interruptTurn forwards turn/interrupt and resumes existing native thread id", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeRpi();
      const { runtime, takeEvent } = yield* openTestSession(fake.spawner);

      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("gpt-4o-mini"),
        runtimePolicy: runtimePolicy("full-access"),
      });

      yield* startTurn(runtime, providerThread, "Long command");
      const turnReq = yield* fake.takeRequest("turn/start");
      const turnId = String(turnReq.params?.["turnId"]);

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: turnId as never,
      });
      const interruptReq = yield* fake.takeRequest("turn/interrupt");
      expect(interruptReq.params).toEqual({ sessionId: "rpi-sess-1", turnId });

      yield* fake.emitNotification("rpi-sess-1", turnId, "turn.completed", {
        state: "interrupted",
        reason: "User interrupted turn",
      });
      const terminal = yield* takeEvent((event) => event.type === "turn.terminal");
      if (terminal.type !== "turn.terminal") {
        throw new Error("Expected turn.terminal");
      }
      expect(terminal.status).toBe("interrupted");

      const resumed = yield* runtime.resumeThread({ providerThread });
      expect(resumed.nativeThreadRef?.nativeId).toBe("rpi-sess-1");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
