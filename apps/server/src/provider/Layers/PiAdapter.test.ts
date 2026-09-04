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

import { PiSettings, ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { makePiAdapter } from "./PiAdapter.ts";
import { checkPiProviderStatus } from "./PiProvider.ts";

const decodePiSettings = Schema.decodeSync(PiSettings);
const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../testFixtures/piRpcMockAgent.mjs");

const makeMockPi = async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-rpc-mock-"));
  const path = NodePath.join(dir, "pi");
  await NodeFSP.writeFile(
    path,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mockAgentPath)} "$@"\n`,
  );
  await NodeFSP.chmod(path, 0o755);
  return path;
};

it.live("maps Pi RPC session and streaming events", () =>
  Effect.gen(function* () {
    const adapter = yield* makePiAdapter(
      decodePiSettings({ binaryPath: yield* Effect.promise(makeMockPi) }),
      { instanceId: ProviderInstanceId.make("pi") },
    );
    const completed = yield* Deferred.make<void>();
    const events: Array<string> = [];
    const eventFiber = yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) => {
        events.push(event.type);
        return event.type === "turn.completed"
          ? Deferred.succeed(completed, undefined)
          : Effect.void;
      }),
      Effect.forkChild,
    );
    const threadId = ThreadId.make("pi-rpc-test");
    const session = yield* adapter.startSession({
      provider: ProviderDriverKind.make("pi"),
      threadId,
      runtimeMode: "full-access",
      modelSelection: {
        instanceId: ProviderInstanceId.make("pi"),
        model: "anthropic/claude-sonnet-4-6",
      },
    });
    assert.deepStrictEqual(session.resumeCursor, {
      schemaVersion: 1,
      sessionPath: "/tmp/pi-mock-session.jsonl",
    });
    yield* adapter.sendTurn({ threadId, input: "hello", attachments: [] });
    yield* Deferred.await(completed);
    for (const type of [
      "session.started",
      "thread.started",
      "turn.started",
      "content.delta",
      "item.started",
      "item.completed",
      "turn.completed",
    ]) {
      assert.include(events, type);
    }
    assert.notInclude(events, "runtime.warning");
    yield* adapter.stopSession(threadId);
    yield* Fiber.interrupt(eventFiber);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("discovers models configured in Pi", () =>
  Effect.gen(function* () {
    const snapshot = yield* checkPiProviderStatus(
      decodePiSettings({ binaryPath: yield* Effect.promise(makeMockPi) }),
    );
    assert.deepStrictEqual(
      snapshot.models.map((model) => model.slug),
      ["anthropic/claude-sonnet-4-6"],
    );
    assert.strictEqual(snapshot.auth.status, "authenticated");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("keeps a steered prompt in the active turn", () =>
  Effect.gen(function* () {
    const adapter = yield* makePiAdapter(
      decodePiSettings({ binaryPath: yield* Effect.promise(makeMockPi) }),
    );
    const completed = yield* Deferred.make<void>();
    const started: Array<string> = [];
    const eventFiber = yield* adapter.streamEvents.pipe(
      Stream.runForEach((event) => {
        if (event.type === "turn.started" && event.turnId) started.push(event.turnId);
        return event.type === "turn.completed"
          ? Deferred.succeed(completed, undefined)
          : Effect.void;
      }),
      Effect.forkChild,
    );
    const threadId = ThreadId.make("pi-rpc-steer-test");
    yield* adapter.startSession({
      provider: ProviderDriverKind.make("pi"),
      threadId,
      runtimeMode: "full-access",
    });
    const initial = yield* adapter.sendTurn({ threadId, input: "keep running", attachments: [] });
    const steered = yield* adapter.sendTurn({ threadId, input: "redirect", attachments: [] });
    assert.strictEqual(steered.turnId, initial.turnId);
    yield* Deferred.await(completed);
    assert.deepStrictEqual(started, [initial.turnId]);
    yield* adapter.stopSession(threadId);
    yield* Fiber.interrupt(eventFiber);
  }).pipe(Effect.provide(NodeServices.layer)),
);
