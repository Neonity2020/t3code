import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { RpiSettings } from "../settings.ts";
import {
  buildInitialRpiProviderSnapshot,
  checkRpiProviderStatus,
  isLocalBaseUrl,
} from "./status.ts";

const decodeRpiSettings = Schema.decodeSync(RpiSettings);
const encodeText = (text: string): Uint8Array => new TextEncoder().encode(text);

function processHandle(options: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(42),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(options.exitCode ?? 0)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(options.exitCode ?? 0),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: options.stdout ? Stream.make(encodeText(options.stdout)) : Stream.empty,
    stderr: options.stderr ? Stream.make(encodeText(options.stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeRpcInitializeHandle(initializeResult: Record<string, unknown>) {
  return Effect.gen(function* () {
    const stdout = yield* Queue.unbounded<Uint8Array>();
    let buffer = "";
    const stdin = Sink.forEach((chunk: Uint8Array) =>
      Effect.gen(function* () {
        buffer += new TextDecoder().decode(chunk);
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const request = JSON.parse(trimmed) as { id?: number; method?: string };
          if (request.method === "initialize" && typeof request.id === "number") {
            yield* Queue.offer(
              stdout,
              encodeText(
                `${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: initializeResult })}\n`,
              ),
            );
          }
        }
      }),
    );
    return ChildProcessSpawner.makeHandle({
      ...processHandle({}),
      exitCode: Effect.never,
      isRunning: Effect.succeed(true),
      stdin,
      stdout: Stream.fromQueue(stdout),
    });
  });
}

function makeRpiSpawnerLayer(options: {
  readonly versionOutput?: string;
  readonly versionExitCode?: number;
  readonly initializeResult?: Record<string, unknown>;
  readonly missingBinary?: boolean;
}) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      if (options.missingBinary) {
        return Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            pathOrDescriptor: "rpi",
          }),
        );
      }
      const args = ChildProcess.isStandardCommand(command) ? command.args : [];
      if (args.includes("--version")) {
        return Effect.succeed(
          processHandle({
            stdout: options.versionOutput ?? "rpi 0.2.0\n",
            exitCode: options.versionExitCode ?? 0,
          }),
        );
      }
      return makeRpcInitializeHandle(
        options.initializeResult ?? {
          serverInfo: { name: "rpi", version: "0.2.0" },
          provider: "openai",
          model: "gpt-4o-mini",
          hasApiKey: true,
        },
      );
    }),
  );
}

describe("isLocalBaseUrl", () => {
  it("recognizes localhost and loopback URLs", () => {
    expect(isLocalBaseUrl("http://localhost:11434/v1")).toBe(true);
    expect(isLocalBaseUrl("http://127.0.0.1:8080/v1")).toBe(true);
    expect(isLocalBaseUrl("http://[::1]:11434/v1")).toBe(true);
    expect(isLocalBaseUrl("https://api.openai.com/v1")).toBe(false);
    expect(isLocalBaseUrl("")).toBe(false);
  });
});

describe("buildInitialRpiProviderSnapshot", () => {
  it.effect("reports disabled when rpi is disabled in settings", () =>
    Effect.gen(function* () {
      const snapshot = yield* buildInitialRpiProviderSnapshot(
        decodeRpiSettings({ enabled: false }),
      );
      expect(snapshot.enabled).toBe(false);
      expect(snapshot.status).toBe("disabled");
      expect(snapshot.installed).toBe(false);
    }),
  );
});

describe("checkRpiProviderStatus", () => {
  it.effect("returns disabled without spawning when disabled", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkRpiProviderStatus(
        decodeRpiSettings({ enabled: false }),
        {},
      ).pipe(
        Effect.provide(makeRpiSpawnerLayer({ missingBinary: true })),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      expect(snapshot.enabled).toBe(false);
      expect(snapshot.status).toBe("disabled");
    }),
  );

  it.effect("returns ready when initialize reports an API key and includes customModels", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkRpiProviderStatus(
        decodeRpiSettings({
          enabled: true,
          provider: "openai",
          model: "gpt-4o-mini",
          customModels: [{ slug: "gpt-4.1", name: "GPT 4.1" }],
        }),
        {},
      ).pipe(
        Effect.provide(
          makeRpiSpawnerLayer({
            initializeResult: {
              serverInfo: { name: "rpi", version: "0.2.0" },
              provider: "openai",
              model: "gpt-4o-mini",
              hasApiKey: true,
            },
          }),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      expect(snapshot.status).toBe("ready");
      expect(snapshot.installed).toBe(true);
      expect(snapshot.version).toBe("0.2.0");
      expect(snapshot.auth.status).toBe("authenticated");
      expect(snapshot.models.map((m) => m.slug)).toEqual(["gpt-4o-mini", "gpt-4.1"]);
      expect(snapshot.models[1]?.name).toBe("GPT 4.1");
    }),
  );

  it.effect("returns warning when unkeyed against a remote endpoint", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkRpiProviderStatus(
        decodeRpiSettings({
          enabled: true,
          provider: "openai",
          baseUrl: "https://api.openai.com/v1",
        }),
        {},
      ).pipe(
        Effect.provide(
          makeRpiSpawnerLayer({
            initializeResult: {
              serverInfo: { name: "rpi", version: "0.2.0" },
              provider: "openai",
              model: "gpt-4o-mini",
              baseUrl: "https://api.openai.com/v1",
              hasApiKey: false,
            },
          }),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      expect(snapshot.status).toBe("warning");
      expect(snapshot.auth.status).toBe("unauthenticated");
      expect(snapshot.message).toContain("No API key configured");
    }),
  );

  it.effect("returns ready when unkeyed against a local baseUrl", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkRpiProviderStatus(
        decodeRpiSettings({
          enabled: true,
          provider: "openai",
          baseUrl: "http://127.0.0.1:11434/v1",
        }),
        {},
      ).pipe(
        Effect.provide(
          makeRpiSpawnerLayer({
            initializeResult: {
              serverInfo: { name: "rpi", version: "0.2.0" },
              provider: "openai",
              model: "qwen2.5-coder",
              baseUrl: "http://127.0.0.1:11434/v1",
              hasApiKey: false,
            },
          }),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      expect(snapshot.status).toBe("ready");
      expect(snapshot.auth.status).toBe("authenticated");
    }),
  );

  it.effect("returns error when rpi binary is missing", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkRpiProviderStatus(
        decodeRpiSettings({ enabled: true, binaryPath: "missing-rpi" }),
        {},
      ).pipe(
        Effect.provide(makeRpiSpawnerLayer({ missingBinary: true })),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      expect(snapshot.status).toBe("error");
      expect(snapshot.installed).toBe(false);
    }),
  );
});
