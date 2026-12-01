// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  ApprovalRequestId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  RpiSettings,
  ThreadId,
} from "@t3tools/contracts";

import { makeRpiAdapter } from "./RpiAdapter.ts";
import { checkRpiProviderStatus } from "./RpiProvider.ts";

const decodeRpiSettings = Schema.decodeSync(RpiSettings);
const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../testFixtures/rpiRpcMockAgent.mjs");

const makeMockRpi = async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "rpi-rpc-mock-"));
  const path = NodePath.join(dir, "rpi");
  await NodeFSP.writeFile(
    path,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockAgentPath)} "$@"\n`,
  );
  await NodeFSP.chmod(path, 0o755);
  return path;
};

it.live("maps rpi RPC session, streaming, approval, diff, and token usage events", () =>
  Effect.gen(function* () {
    const adapter = yield* makeRpiAdapter(
      decodeRpiSettings({ binaryPath: yield* Effect.promise(makeMockRpi) }),
      { instanceId: ProviderInstanceId.make("rpi") },
    );
    const completed = yield* Deferred.make<void>();
    const events: Array<ProviderRuntimeEvent> = [];
    const threadId = ThreadId.make("rpi-rpc-test");

    const eventFiber = yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          events.push(event);
          if (event.type === "request.opened") {
            yield* adapter.respondToRequest(
              threadId,
              ApprovalRequestId.make(event.requestId ?? "approval-1"),
              "accept",
            );
          }
          if (event.type === "turn.completed") {
            yield* Deferred.succeed(completed, undefined);
          }
        }),
      ),
      Effect.forkChild,
    );

    const session = yield* adapter.startSession({
      provider: ProviderDriverKind.make("rpi"),
      threadId,
      runtimeMode: "approval-required",
      modelSelection: {
        instanceId: ProviderInstanceId.make("rpi"),
        model: "gpt-4o-mini",
      },
    });
    assert.deepStrictEqual(session.resumeCursor, {
      schemaVersion: 1,
      sessionId: "session-mock-1",
    });

    yield* adapter.sendTurn({ threadId, input: "hello", attachments: [] });
    yield* Deferred.await(completed);

    const eventTypes = events.map((event) => event.type);
    for (const type of [
      "session.started",
      "thread.started",
      "turn.started",
      "item.started",
      "content.delta",
      "request.opened",
      "request.resolved",
      "item.completed",
      "turn.diff.updated",
      "thread.token-usage.updated",
      "turn.completed",
    ]) {
      assert.include(eventTypes, type);
    }
    assert.notInclude(eventTypes, "runtime.warning");
    const completedEvent = events.find((event) => event.type === "turn.completed");
    assert.strictEqual(
      completedEvent?.type === "turn.completed" ? completedEvent.payload.state : undefined,
      "completed",
    );

    yield* adapter.stopSession(threadId);
    yield* Fiber.interrupt(eventFiber);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("resumes rpi session and switches models in-session", () =>
  Effect.gen(function* () {
    const adapter = yield* makeRpiAdapter(
      decodeRpiSettings({ binaryPath: yield* Effect.promise(makeMockRpi) }),
      { instanceId: ProviderInstanceId.make("rpi") },
    );
    const completed = yield* Deferred.make<void>();
    const textChunks: Array<string> = [];
    const threadId = ThreadId.make("rpi-rpc-resume-test");

    const eventFiber = yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) => {
        if (event.type === "content.delta" && event.payload.streamKind === "assistant_text") {
          textChunks.push(event.payload.delta);
        }
        return event.type === "turn.completed"
          ? Deferred.succeed(completed, undefined)
          : Effect.void;
      }),
      Effect.forkChild,
    );

    const session = yield* adapter.startSession({
      provider: ProviderDriverKind.make("rpi"),
      threadId,
      runtimeMode: "full-access",
      resumeCursor: { schemaVersion: 1, sessionId: "resumed-session-99" },
    });
    assert.deepStrictEqual(session.resumeCursor, {
      schemaVersion: 1,
      sessionId: "resumed-session-99",
    });

    yield* adapter.sendTurn({
      threadId,
      input: "switch model",
      attachments: [],
      modelSelection: {
        instanceId: ProviderInstanceId.make("rpi"),
        model: "gpt-4.1-mini",
      },
    });
    yield* Deferred.await(completed);
    assert.include(textChunks.join(""), "done:gpt-4.1-mini");

    yield* adapter.stopSession(threadId);
    yield* Fiber.interrupt(eventFiber);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("interrupts a pending rpi approval turn cleanly", () =>
  Effect.gen(function* () {
    const adapter = yield* makeRpiAdapter(
      decodeRpiSettings({ binaryPath: yield* Effect.promise(makeMockRpi) }),
      { instanceId: ProviderInstanceId.make("rpi") },
    );
    const completed = yield* Deferred.make<ProviderRuntimeEvent>();
    const resolved = yield* Deferred.make<void>();
    const threadId = ThreadId.make("rpi-rpc-interrupt-test");

    const eventFiber = yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type === "request.opened") {
            yield* adapter.interruptTurn(threadId, event.turnId);
          }
          if (event.type === "request.resolved") {
            yield* Deferred.succeed(resolved, undefined);
          }
          if (event.type === "turn.completed") {
            yield* Deferred.succeed(completed, event);
          }
        }),
      ),
      Effect.forkChild,
    );

    yield* adapter.startSession({
      provider: ProviderDriverKind.make("rpi"),
      threadId,
      runtimeMode: "approval-required",
    });
    yield* adapter.sendTurn({ threadId, input: "interrupt-wait", attachments: [] });

    yield* Deferred.await(resolved);
    const finalEvent = yield* Deferred.await(completed);
    assert.strictEqual(
      finalEvent.type === "turn.completed" ? finalEvent.payload.state : undefined,
      "interrupted",
    );

    yield* adapter.stopSession(threadId);
    yield* Fiber.interrupt(eventFiber);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("reports rpi provider status for keyed, unkeyed, local, and missing binaries", () =>
  Effect.gen(function* () {
    const mockBinary = yield* Effect.promise(makeMockRpi);

    const ready = yield* checkRpiProviderStatus(decodeRpiSettings({ binaryPath: mockBinary }), {
      RPI_API_KEY: "test-key",
    });
    assert.strictEqual(ready.status, "ready");
    assert.strictEqual(ready.auth.status, "authenticated");
    assert.strictEqual(ready.version, "0.2.0");
    assert.strictEqual(ready.models[0]?.slug, "gpt-4o-mini");

    const unauthenticated = yield* checkRpiProviderStatus(
      decodeRpiSettings({ binaryPath: mockBinary }),
      {
        RPI_API_KEY: "",
        OPENAI_API_KEY: "",
        ANTHROPIC_API_KEY: "",
        DEEPSEEK_API_KEY: "",
      },
    );
    assert.strictEqual(unauthenticated.status, "warning");
    assert.strictEqual(unauthenticated.auth.status, "unauthenticated");

    const local = yield* checkRpiProviderStatus(
      decodeRpiSettings({
        binaryPath: mockBinary,
        baseUrl: "http://localhost:11434/v1",
        model: "qwen3",
      }),
      {
        RPI_API_KEY: "",
        OPENAI_API_KEY: "",
      },
    );
    assert.strictEqual(local.status, "ready");
    assert.strictEqual(local.auth.status, "authenticated");
    assert.strictEqual(local.models[0]?.slug, "qwen3");

    const missing = yield* checkRpiProviderStatus(
      decodeRpiSettings({ binaryPath: "/nonexistent/path/to/rpi-missing-bin" }),
    );
    assert.strictEqual(missing.installed, false);
    assert.strictEqual(missing.status, "error");
  }).pipe(Effect.provide(NodeServices.layer)),
);
