import {
  type ModelCapabilities,
  ProviderDriverKind,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  buildServerProvider,
  type CommandResult,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  nonEmptyTrimmed,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  type ProviderProbeResult,
  resolveProviderProbeTimeoutMs,
  type ServerProviderDraft,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";

function detailFromResult(result: CommandResult): string | undefined {
  return nonEmptyTrimmed(result.stderr) ?? nonEmptyTrimmed(result.stdout);
}
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { RpiSettings } from "../settings.ts";
import { makeRpiRpcConnection, rpiRecordField, rpiRecordString } from "./rpc.ts";

const RPI_DRIVER_KIND = ProviderDriverKind.make("rpi");
const RPI_PRESENTATION = {
  displayName: "rpi",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  supportsConversationRollback: false,
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });

export interface RpiInitializeResult {
  readonly version?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly hasApiKey?: boolean | undefined;
}

export function buildRpiProcessEnv(
  settings: RpiSettings,
  environment?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...environment };
  const provider = nonEmptyTrimmed(settings.provider);
  if (provider) {
    env.RPI_PROVIDER = provider;
  }
  const model = nonEmptyTrimmed(settings.model);
  if (model) {
    env.RPI_MODEL = model;
  }
  const baseUrl = nonEmptyTrimmed(settings.baseUrl);
  if (baseUrl) {
    env.RPI_BASE_URL = baseUrl;
  }
  env.RPI_ALLOW_SHELL = settings.allowShell ? "true" : "false";
  return env;
}

export function isLocalBaseUrl(url: string | undefined): boolean {
  const trimmed = nonEmptyTrimmed(url);
  if (!trimmed) return false;
  try {
    const hostname = new URL(trimmed).hostname.toLowerCase();
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "::1" ||
      hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

export function parseRpiInitializePayload(result: unknown): RpiInitializeResult | undefined {
  if (!Predicate.isObject(result)) return undefined;
  const serverInfo = rpiRecordField(result, "serverInfo");
  const version = Predicate.isObject(serverInfo)
    ? nonEmptyTrimmed(rpiRecordString(serverInfo, "version"))
    : undefined;
  const hasApiKeyRaw = rpiRecordField(result, "hasApiKey");
  return {
    version,
    provider: nonEmptyTrimmed(rpiRecordString(result, "provider")),
    model: nonEmptyTrimmed(rpiRecordString(result, "model")),
    baseUrl: nonEmptyTrimmed(rpiRecordString(result, "baseUrl")),
    hasApiKey: typeof hasApiKeyRaw === "boolean" ? hasApiKeyRaw : undefined,
  };
}

function rpiModels(
  settings: RpiSettings,
  discovered?: RpiInitializeResult,
): ReadonlyArray<ServerProviderModel> {
  const primarySlug =
    nonEmptyTrimmed(discovered?.model) ?? nonEmptyTrimmed(settings.model) ?? "gpt-4o-mini";
  const subProvider = nonEmptyTrimmed(discovered?.provider) ?? nonEmptyTrimmed(settings.provider);
  const builtInModels: ReadonlyArray<ServerProviderModel> = [
    {
      slug: primarySlug,
      name: primarySlug,
      ...(subProvider ? { subProvider } : {}),
      isCustom: false,
      isDefault: true,
      capabilities: EMPTY_CAPABILITIES,
    },
  ];
  return providerModelsFromSettings(builtInModels, settings.customModels, EMPTY_CAPABILITIES);
}

function buildRpiSnapshot(
  settings: RpiSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  discovered?: RpiInitializeResult,
): ServerProviderDraft {
  return buildServerProvider({
    driver: RPI_DRIVER_KIND,
    presentation: RPI_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: rpiModels(settings, discovered),
    probe,
  });
}

export const buildInitialRpiProviderSnapshot = Effect.fn("RpiProvider.buildInitialSnapshot")(
  function* (settings: RpiSettings): Effect.fn.Return<ServerProviderDraft> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return buildRpiSnapshot(settings, checkedAt, {
      installed: settings.enabled,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: settings.enabled
        ? "Checking rpi CLI availability..."
        : "rpi is disabled in T3 Code settings.",
    });
  },
);

const probeInitializeViaRpc = Effect.fn("probeInitializeViaRpc")(function* (
  settings: RpiSettings,
  environment: NodeJS.ProcessEnv,
  timeoutMs: number,
) {
  const connection = yield* makeRpiRpcConnection({
    command: settings.binaryPath || "rpi",
    args: ["--mode", "rpc"],
    env: environment,
  });
  const result = yield* connection.request("initialize", {}, timeoutMs);
  yield* connection.terminate;
  return parseRpiInitializePayload(result);
}, Effect.scoped);

export const checkRpiProviderStatus = Effect.fn("RpiProvider.checkStatus")(function* (
  settings: RpiSettings,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  if (!settings.enabled) {
    return yield* buildInitialRpiProviderSnapshot(settings);
  }

  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const probeEnv = providerProbeEnvironment(buildRpiProcessEnv(settings, environment));
  const timeoutMs = resolveProviderProbeTimeoutMs("rpi", DEFAULT_TIMEOUT_MS, probeEnv);

  const versionResult = yield* Effect.gen(function* () {
    const spawnCommand = yield* resolveSpawnCommand(settings.binaryPath || "rpi", ["--version"], {
      env: probeEnv,
    });
    return yield* spawnAndCollect(
      settings.binaryPath || "rpi",
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: probeEnv,
        extendEnv: false,
        shell: spawnCommand.shell,
      }),
    );
  }).pipe(Effect.timeoutOption(timeoutMs), Effect.result);

  if (Result.isFailure(versionResult)) {
    const missing = isCommandMissingCause(versionResult.failure);
    return buildRpiSnapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "rpi CLI (`rpi`) is not installed or not on PATH."
        : "Failed to execute rpi CLI health check.",
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildRpiSnapshot(settings, checkedAt, {
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "rpi CLI timed out while running `rpi --version`.",
    });
  }

  const versionOutput = versionResult.success.value;
  const cliVersion = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return buildRpiSnapshot(settings, checkedAt, {
      installed: true,
      version: cliVersion,
      status: "error",
      auth: { status: "unknown" },
      message: detailFromResult(versionOutput) ?? "rpi CLI is installed but failed to run.",
    });
  }

  const initResult = yield* probeInitializeViaRpc(settings, probeEnv, timeoutMs).pipe(
    Effect.timeoutOption(timeoutMs),
    Effect.result,
  );

  if (Result.isFailure(initResult)) {
    const err = initResult.failure;
    const message =
      err._tag === "RpiRpcError" && err.detail
        ? err.detail
        : "Could not initialize rpi RPC server.";
    return buildRpiSnapshot(settings, checkedAt, {
      installed: true,
      version: cliVersion,
      status: "warning",
      auth: { status: "unknown" },
      message,
    });
  }

  if (Option.isNone(initResult.success)) {
    return buildRpiSnapshot(settings, checkedAt, {
      installed: true,
      version: cliVersion,
      status: "warning",
      auth: { status: "unknown" },
      message: "rpi RPC initialize timed out.",
    });
  }

  const discovered = initResult.success.value;
  if (!discovered) {
    return buildRpiSnapshot(settings, checkedAt, {
      installed: true,
      version: cliVersion,
      status: "warning",
      auth: { status: "unknown" },
      message: "Could not parse rpi RPC initialize response.",
    });
  }

  const version = discovered.version ?? cliVersion;
  const effectiveBaseUrl = discovered.baseUrl ?? nonEmptyTrimmed(settings.baseUrl);
  if (discovered.hasApiKey === false && !isLocalBaseUrl(effectiveBaseUrl)) {
    const providerName = discovered.provider ?? nonEmptyTrimmed(settings.provider) ?? "openai";
    return buildRpiSnapshot(
      settings,
      checkedAt,
      {
        installed: true,
        version,
        status: "warning",
        auth: { status: "unauthenticated" },
        message: `No API key configured for rpi provider '${providerName}'. Set RPI_API_KEY or the provider API key environment variable.`,
      },
      discovered,
    );
  }

  return buildRpiSnapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version,
      status: "ready",
      auth: { status: "authenticated" },
    },
    discovered,
  );
});
