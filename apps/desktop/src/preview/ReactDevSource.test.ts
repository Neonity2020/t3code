import { expect, it } from "vite-plus/test";

import { mapReactDevModule } from "./ReactDevSource.ts";

function inlineSourceMap(source: string): string {
  return btoa(JSON.stringify({ version: 3, mappings: ";;;;AAGA", names: [], sources: [source] }));
}

it("maps a generated Vite JSX call to its original workspace line", () => {
  const moduleSource = [
    'var _jsxFileName = "/project/src/Checkout.tsx";',
    `//# sourceMappingURL=data:application/json;base64,${inlineSourceMap("Checkout.tsx")}`,
  ].join("\n");

  expect(mapReactDevModule(moduleSource, { line: 5, column: 25 })).toEqual({
    functionName: null,
    fileName: "/project/src/Checkout.tsx",
    lineNumber: 4,
    columnNumber: 1,
  });
});

it("does not infer a workspace file when the source map points at a different module", () => {
  const moduleSource = [
    'var _jsxFileName = "/project/src/Checkout.tsx";',
    `//# sourceMappingURL=data:application/json;base64,${inlineSourceMap("../Checkout.tsx")}`,
  ].join("\n");

  expect(mapReactDevModule(moduleSource, { line: 5, column: 25 })).toBeNull();
});
