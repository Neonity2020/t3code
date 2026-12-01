// Shared with the client settings form; keep schema code browser-safe.
import {
  CustomModelSetting,
  makeBinaryPathSetting,
  makeProviderSettingsSchema,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const RpiSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("rpi").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the rpi coding agent binary with stdio RPC support.",
        providerSettingsForm: { placeholder: "rpi", clearWhenEmpty: "omit" },
      }),
    ),
    provider: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("openai")),
      Schema.annotateKey({
        title: "Model provider",
        description: "rpi upstream provider name, such as openai, anthropic, mimo, or deepseek.",
        providerSettingsForm: { placeholder: "openai", clearWhenEmpty: "omit" },
      }),
    ),
    model: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("gpt-4o-mini")),
      Schema.annotateKey({
        title: "Model",
        description: "Model ID selected for rpi sessions.",
        providerSettingsForm: { placeholder: "gpt-4o-mini", clearWhenEmpty: "omit" },
      }),
    ),
    baseUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API base URL",
        description: "Optional API root including the version segment.",
        providerSettingsForm: { placeholder: "Use provider default", clearWhenEmpty: "omit" },
      }),
    ),
    allowShell: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({
        title: "Allow shell commands",
        description: "Allow rpi to run shell commands in the project workspace.",
        providerSettingsForm: { control: "switch", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["binaryPath", "provider", "model", "baseUrl", "allowShell"] },
);
export type RpiSettings = typeof RpiSettings.Type;
