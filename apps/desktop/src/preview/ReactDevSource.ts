import { TraceMap, originalPositionFor } from "@jridgewell/trace-mapping";

const MAX_MODULE_BYTES = 2 * 1024 * 1024;

async function fetchModuleSource(url: URL): Promise<string | null> {
  // oxlint-disable-next-line effecttsgo/global-fetch -- Runs in the preview page world to read its own module.
  const response = await fetch(url, {
    mode: "same-origin",
    redirect: "error",
    signal: AbortSignal.timeout(3_000),
  });
  if (!response.ok || !response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let source = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return source + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > MAX_MODULE_BYTES) {
        await reader.cancel();
        return null;
      }
      source += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export function mapReactDevModule(
  moduleSource: string,
  generated: { line: number; column: number },
) {
  // Vite's JSX dev transform includes the absolute filename even when its inline map
  // only carries the filename relative to the module URL.
  const filenameLiteral = moduleSource.match(
    /\b(?:const|let|var)\s+_jsxFileName\d*\s*=\s*("(?:[^"\\]|\\.)*")/u,
  )?.[1];
  const inlineMap = moduleSource.match(
    /\/\/# sourceMappingURL=data:application\/json(?:;charset=utf-8)?;base64,([A-Za-z0-9+/=]+)\s*$/u,
  )?.[1];
  if (!inlineMap) return null;

  const bytes = Uint8Array.from(atob(inlineMap), (character) => character.charCodeAt(0));
  const original = originalPositionFor(new TraceMap(new TextDecoder().decode(bytes)), {
    line: generated.line,
    column: generated.column - 1,
  });
  if (!original.source || !original.line) return null;
  const filename: unknown = filenameLiteral ? JSON.parse(filenameLiteral) : original.source;
  if (
    typeof filename !== "string" ||
    !/^(?:[A-Za-z]:[\\/]|\/)/u.test(filename) ||
    (original.source !== filename && original.source !== filename.split(/[\\/]/u).at(-1))
  ) {
    return null;
  }
  return {
    functionName: original.name,
    fileName: filename,
    lineNumber: original.line,
    columnNumber: original.column + 1,
  };
}

export async function reactDevSource(fiber: object | null) {
  // React 19's JSX development runtime records a generated JavaScript position on the fiber.
  const debugStack: unknown = fiber === null ? null : Reflect.get(fiber, "_debugStack");
  const stack = debugStack instanceof Error ? debugStack.stack : null;
  if (typeof stack !== "string" || !stack.startsWith("Error: react-stack-top-frame\n")) return null;

  const [, factory, caller] = stack.split("\n", 3);
  if (!factory?.includes("jsxDEV")) return null;
  const match = caller?.match(/(https?:\/\/[^\s()]+):(\d+):(\d+)\)?$/u);
  if (!match?.[1]) return null;
  try {
    const url = new URL(match[1]);
    if (
      url.origin !== location.origin ||
      !/\.[jt]sx$/iu.test(url.pathname) ||
      /(?:^|\/)node_modules\//u.test(url.pathname)
    ) {
      return null;
    }
    const source = await fetchModuleSource(url);
    return source === null
      ? null
      : mapReactDevModule(source, { line: Number(match[2]), column: Number(match[3]) });
  } catch {
    return null;
  }
}
