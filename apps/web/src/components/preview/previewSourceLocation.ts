import type { PickedElementPayload } from "@t3tools/contracts";
import { parseFileUrlHref } from "@t3tools/shared/fileLinks";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";

function sourceFilePath(fileName: string, pageUrl: string): string | null {
  try {
    if (fileName.startsWith("file://")) {
      const url = new URL(fileName);
      const target = url.hostname === "" ? parseFileUrlHref(fileName) : null;
      return target ? decodeURIComponent(target.path) : null;
    }
    if (/^https?:\/\//iu.test(fileName)) {
      const url = new URL(fileName);
      const vitePrefix = "/@fs/";
      if (url.origin !== new URL(pageUrl).origin || !url.pathname.startsWith(vitePrefix))
        return null;
      const path = decodeURIComponent(url.pathname.slice(vitePrefix.length));
      return /^[A-Za-z]:\//u.test(path) || path.startsWith("/") ? path : `/${path}`;
    }
    return fileName;
  } catch {
    return null;
  }
}

export function previewSourceLocation(
  picked: Pick<PickedElementPayload, "pageUrl" | "source" | "stack">,
  workspaceRoot: string,
): { path: string; line: number } | null {
  for (const frame of [picked.source, ...picked.stack]) {
    const fileName = frame?.fileName;
    const line = frame?.lineNumber;
    if (!fileName || fileName.length > 4096 || !line || !Number.isSafeInteger(line) || line < 1)
      continue;
    const explicitPrefix = "t3-source:";
    const absolutePath = sourceFilePath(fileName, picked.pageUrl);
    const relativePath = fileName.startsWith(explicitPrefix)
      ? fileName.slice(explicitPrefix.length)
      : absolutePath === null
        ? null
        : workspaceRelativeFilePath(absolutePath, workspaceRoot);
    if (
      !relativePath ||
      /[\\:\u0000-\u001F\u007F]/u.test(relativePath) ||
      /%[0-9a-f]{2}/iu.test(relativePath) ||
      relativePath.split("/").some((part) => part === "" || part === "." || part === "..") ||
      !/\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|css|s[ac]ss|less|mdx)$/iu.test(relativePath)
    ) {
      continue;
    }
    return { path: relativePath, line };
  }
  return null;
}
