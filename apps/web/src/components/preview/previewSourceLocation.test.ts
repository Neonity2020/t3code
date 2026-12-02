import { expect, it } from "vite-plus/test";

import { previewSourceLocation } from "./previewSourceLocation";

const pageUrl = "http://localhost:5173/";
const frame = (fileName: string, lineNumber = 42) => ({
  fileName,
  lineNumber,
  columnNumber: null,
  functionName: "ProfileButton",
});

it.each([
  ["/work/project/src/ProfileButton.tsx", "/work/project", "src/ProfileButton.tsx"],
  ["file:///work/project/src/Profile%20Button.tsx", "/work/project", "src/Profile Button.tsx"],
  [
    "http://localhost:5173/@fs/work/project/src/ProfileButton.tsx?t=1",
    "/work/project",
    "src/ProfileButton.tsx",
  ],
  ["C:\\repo\\Src\\Button.vue", "c:/repo", "Src/Button.vue"],
  ["t3-source:src/ProfileButton.svelte", "/work/project", "src/ProfileButton.svelte"],
])("maps a source frame %s to a workspace file and line", (fileName, root, path) => {
  expect(previewSourceLocation({ pageUrl, source: frame(fileName), stack: [] }, root)).toEqual({
    path,
    line: 42,
  });
});

it.each([
  "/work/project-copy/src/Button.tsx",
  "/work/project/../Button.tsx",
  "/work/project/src/../../Button.tsx",
  "t3-source:src/../Button.tsx",
  "t3-source:/Button.tsx",
  "t3-source:src\\..\\Button.tsx",
  "t3-source:src/..%2fButton.tsx",
  "http://example.test/@fs/work/project/src/Button.tsx",
  "http://localhost:5173/assets/Button.js",
  "file://other-host/work/project/src/Button.tsx",
  "src/Button.tsx",
])("rejects ambiguous or outside-workspace metadata %s", (fileName) => {
  expect(
    previewSourceLocation({ pageUrl, source: frame(fileName), stack: [] }, "/work/project"),
  ).toBeNull();
});

it("uses the nearest mapped frame with a valid line", () => {
  expect(
    previewSourceLocation(
      {
        pageUrl,
        source: frame("/node_modules/kit/index.js"),
        stack: [
          frame("/work/project/src/Button.tsx", 0),
          frame("/work/project/src/Button.tsx", 27),
          frame("/work/project/src/App.tsx"),
        ],
      },
      "/work/project",
    ),
  ).toEqual({ path: "src/Button.tsx", line: 27 });
});
