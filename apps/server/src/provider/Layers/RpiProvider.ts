import {
  type ModelCapabilities,
  type RpiSettings,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";

import {
  buildServerProvider,
  detailFromResult,
  isCommandMissingCause,
  nonEmptyTrimmed,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";

const RPI_PRESENTATION = {
  displayName: "rpi",
  showInteractionModeToggle: false,
} as const;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });

export interface RpiInitializeResult {
  readonly version?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly hasApiKey?: boolean | undefined;
  readonly errorMessage?: string | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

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

export function parseRpiInitializeResponse(output: string): RpiInitializeResult | undefined {
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed) || parsed.id !== 1) continue;
      if (isRecord(parsed.error)) {
        const message =
          typeof parsed.error.message === "string"
            ? nonEmptyTrimmed(parsed.error.message)
            : undefined;
        return {
          errorMessage: message ?? "rpi initialize returned an error.",
        };
      }
      if (!isRecord(parsed.result)) continue;
      const result = parsed.result;
      const serverInfo = isRecord(result.serverInfo) ? result.serverInfo : undefined;
      return {
        version:
          serverInfo && typeof serverInfo.version === "string"
            ? nonEmptyTrimmed(serverInfo.version)
            : undefined,
        provider:
          typeof result.provider === "string" ? nonEmptyTrimmed(result.provider) : undefined,
        model: typeof result.model === "string" ? nonEmptyTrimmed(result.model) : undefined,
        baseUrl: typeof result.baseUrl === "string" ? nonEmptyTrimmed(result.baseUrl) : undefined,
        hasApiKey: typeof result.hasApiKey === "boolean" ? result.hasApiKey : undefined,
      };
    } catch {
      // Ignore non-JSON lines on stdout.
    }
  }
  return undefined;
}

function rpiModels(
  settings: RpiSettings,
  discovered?: { readonly model?: string | undefined; readonly provider?: string | undefined },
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

export const buildInitialRpiProviderSnapshot = (
  settings: RpiSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.map(DateTime.now, DateTime.formatIso).pipe(
    Effect.map((checkedAt) =>
      buildServerProvider({
        presentation: RPI_PRESENTATION,
        enabled: settings.enabled,
        checkedAt,
        models: rpiModels(settings),
        probe: settings.enabled
          ? {
              installed: true,
              version: null,
              status: "warning",
              auth: { status: "unknown" },
              message: "Checking rpi CLI availability...",
            }
          : {
              installed: false,
              version: null,
              status: "warning",
              auth: { status: "unknown" },
              message: "rpi is disabled in T3 Code settings.",
            },
      }),
    ),
  );

export const checkRpiProviderStatus = (
  settings: RpiSettings,
  environment?: NodeJS.ProcessEnv,
): Effect.Effect<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    if (!settings.enabled) {
      return yield* buildInitialRpiProviderSnapshot(settings);
    }

    const processEnv = buildRpiProcessEnv(settings, environment);
    const versionResult = yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(settings.binaryPath, ["--version"], {
        env: processEnv,
        extendEnv: true,
      }),
    ).pipe(Effect.timeoutOption("4 seconds"), Effect.result);

    if (Result.isFailure(versionResult)) {
      const error = versionResult.failure;
      return buildServerProvider({
        presentation: RPI_PRESENTATION,
        enabled: true,
        checkedAt,
        models: rpiModels(settings),
        probe: {
          installed: !isCommandMissingCause(error),
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: isCommandMissingCause(error)
            ? "rpi CLI (`rpi`) is not installed or not on PATH."
            : "Failed to execute rpi CLI health check.",
        },
      });
    }

    if (Option.isNone(versionResult.success)) {
      return buildServerProvider({
        presentation: RPI_PRESENTATION,
        enabled: true,
        checkedAt,
        models: rpiModels(settings),
        probe: {
          installed: true,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: "rpi CLI timed out while running `rpi --version`.",
        },
      });
    }

    const versionOutput = versionResult.success.value;
    const cliVersion = parseGenericCliVersion(`${versionOutput.stdout}\n${versionOutput.stderr}`);
    if (versionOutput.code !== 0) {
      return buildServerProvider({
        presentation: RPI_PRESENTATION,
        enabled: true,
        checkedAt,
        models: rpiModels(settings),
        probe: {
          installed: true,
          version: cliVersion,
          status: "error",
          auth: { status: "unknown" },
          message: detailFromResult(versionOutput) ?? "rpi CLI is installed but failed to run.",
        },
      });
    }

    const initResult = yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(settings.binaryPath, ["--mode", "rpc"], {
        env: processEnv,
        extendEnv: true,
      }),
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","method":"notifications/exit"}\n',
    ).pipe(Effect.timeoutOption("4 seconds"), Effect.result);

    if (Result.isFailure(initResult)) {
      return buildServerProvider({
        presentation: RPI_PRESENTATION,
        enabled: true,
        checkedAt,
        models: rpiModels(settings),
        probe: {
          installed: true,
          version: cliVersion,
          status: "warning",
          auth: { status: "unknown" },
          message: "Could not initialize rpi RPC server.",
        },
      });
    }

    if (Option.isNone(initResult.success)) {
      return buildServerProvider({
        presentation: RPI_PRESENTATION,
        enabled: true,
        checkedAt,
        models: rpiModels(settings),
        probe: {
          installed: true,
          version: cliVersion,
          status: "warning",
          auth: { status: "unknown" },
          message: "rpi RPC initialize timed out.",
        },
      });
    }

    const initOutput = initResult.success.value;
    const parsedInit = parseRpiInitializeResponse(initOutput.stdout);
    const version = parsedInit?.version ?? cliVersion;
    const models = rpiModels(settings, parsedInit);

    if (initOutput.code !== 0) {
      return buildServerProvider({
        presentation: RPI_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        probe: {
          installed: true,
          version,
          status: "error",
          auth: { status: "unknown" },
          message:
            parsedInit?.errorMessage ??
            detailFromResult(initOutput) ??
            "rpi RPC mode failed to initialize.",
        },
      });
    }

    if (!parsedInit) {
      return buildServerProvider({
        presentation: RPI_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        probe: {
          installed: true,
          version,
          status: "warning",
          auth: { status: "unknown" },
          message: "Could not parse rpi RPC initialize response.",
        },
      });
    }

    if (parsedInit.errorMessage) {
      return buildServerProvider({
        presentation: RPI_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        probe: {
          installed: true,
          version,
          status: "warning",
          auth: { status: "unknown" },
          message: parsedInit.errorMessage,
        },
      });
    }

    const effectiveBaseUrl = parsedInit.baseUrl ?? nonEmptyTrimmed(settings.baseUrl);
    if (parsedInit.hasApiKey === true || isLocalBaseUrl(effectiveBaseUrl)) {
      return buildServerProvider({
        presentation: RPI_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        probe: {
          installed: true,
          version,
          status: "ready",
          auth: { status: "authenticated" },
        },
      });
    }

    if (parsedInit.hasApiKey === false) {
      const providerName = parsedInit.provider ?? nonEmptyTrimmed(settings.provider) ?? "openai";
      return buildServerProvider({
        presentation: RPI_PRESENTATION,
        enabled: true,
        checkedAt,
        models,
        probe: {
          installed: true,
          version,
          status: "warning",
          auth: { status: "unauthenticated" },
          message: `No API key configured for rpi provider '${providerName}'. Set RPI_API_KEY or the provider API key environment variable.`,
        },
      });
    }

    return buildServerProvider({
      presentation: RPI_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: { status: "authenticated" },
      },
    });
  });
