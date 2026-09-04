import {
  type ModelCapabilities,
  type PiSettings,
  type ServerProvider,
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
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
  type ServerProviderDraft,
} from "../providerSnapshot.ts";

const PI_PRESENTATION = {
  displayName: "Pi",
  showInteractionModeToggle: false,
} as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const piModels = (models: ReadonlyArray<ServerProviderModel>) =>
  providerModelsFromSettings(models, [], EMPTY_CAPABILITIES);

export function parsePiAvailableModels(output: string): ReadonlyArray<ServerProviderModel> {
  for (const line of output.split("\n")) {
    try {
      const response = JSON.parse(line) as {
        command?: unknown;
        success?: unknown;
        data?: { models?: ReadonlyArray<{ provider?: unknown; id?: unknown; name?: unknown }> };
      };
      if (response.command !== "get_available_models" || response.success !== true) continue;
      return (response.data?.models ?? []).flatMap((model) => {
        if (typeof model.provider !== "string" || typeof model.id !== "string") return [];
        const slug = `${model.provider}/${model.id}`;
        return [
          {
            slug,
            name: typeof model.name === "string" && model.name.trim() ? model.name : slug,
            isCustom: false,
            capabilities: EMPTY_CAPABILITIES,
          },
        ];
      });
    } catch {
      // Pi RPC can emit non-JSON diagnostics before the response.
    }
  }
  return [];
}

export const buildInitialPiProviderSnapshot = (
  settings: PiSettings,
): Effect.Effect<ServerProviderDraft> =>
  Effect.map(DateTime.now, DateTime.formatIso).pipe(
    Effect.map((checkedAt) =>
      buildServerProvider({
        presentation: PI_PRESENTATION,
        enabled: settings.enabled,
        checkedAt,
        models: piModels([]),
        probe: settings.enabled
          ? {
              installed: true,
              version: null,
              status: "warning",
              auth: { status: "unknown" },
              message: "Checking Pi CLI availability...",
            }
          : {
              installed: false,
              version: null,
              status: "warning",
              auth: { status: "unknown" },
              message: "Pi is disabled in T3 Code settings.",
            },
      }),
    ),
  );

export const checkPiProviderStatus = (
  settings: PiSettings,
  environment?: NodeJS.ProcessEnv,
): Effect.Effect<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
    if (!settings.enabled) {
      return yield* buildInitialPiProviderSnapshot(settings);
    }

    const result = yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(settings.binaryPath, ["--version"], {
        ...(environment ? { env: environment, extendEnv: true } : {}),
      }),
    ).pipe(Effect.timeoutOption("4 seconds"), Effect.result);
    if (Result.isFailure(result)) {
      const error = result.failure;
      return buildServerProvider({
        presentation: PI_PRESENTATION,
        enabled: true,
        checkedAt,
        models: piModels([]),
        probe: {
          installed: !isCommandMissingCause(error),
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: isCommandMissingCause(error)
            ? "Pi CLI (`pi`) is not installed or not on PATH."
            : "Failed to execute Pi CLI health check.",
        },
      });
    }
    if (Option.isNone(result.success)) {
      return buildServerProvider({
        presentation: PI_PRESENTATION,
        enabled: true,
        checkedAt,
        models: piModels([]),
        probe: {
          installed: true,
          version: null,
          status: "error",
          auth: { status: "unknown" },
          message: "Pi CLI timed out while running `pi --version`.",
        },
      });
    }

    const output = result.success.value;
    const version = parseGenericCliVersion(`${output.stdout}\n${output.stderr}`);
    const modelsResult = yield* spawnAndCollect(
      settings.binaryPath,
      ChildProcess.make(settings.binaryPath, ["--mode", "rpc"], {
        ...(environment ? { env: environment, extendEnv: true } : {}),
      }),
      '{"type":"get_available_models"}\n',
    ).pipe(Effect.timeoutOption("4 seconds"), Effect.result);
    const models =
      Result.isSuccess(modelsResult) &&
      Option.isSome(modelsResult.success) &&
      modelsResult.success.value.code === 0
        ? piModels(parsePiAvailableModels(modelsResult.success.value.stdout))
        : piModels([]);
    const modelsAvailable = models.length > 0;
    return buildServerProvider({
      presentation: PI_PRESENTATION,
      enabled: true,
      checkedAt,
      models,
      probe:
        output.code === 0 && modelsAvailable
          ? { installed: true, version, status: "ready", auth: { status: "authenticated" } }
          : output.code === 0 &&
              Result.isSuccess(modelsResult) &&
              Option.isSome(modelsResult.success)
            ? {
                installed: true,
                version,
                status: "warning",
                auth: { status: "unauthenticated" },
                message: "No models are configured in Pi.",
              }
            : output.code === 0
              ? {
                  installed: true,
                  version,
                  status: "warning",
                  auth: { status: "unknown" },
                  message: "Could not read configured Pi models.",
                }
              : {
                  installed: true,
                  version,
                  status: "error",
                  auth: { status: "unknown" },
                  message: "Pi CLI is installed but failed to run.",
                },
    });
  });
