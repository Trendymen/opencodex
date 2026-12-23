import { lstatSync, readFileSync, writeFileSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const HEAD_CLOSE_TAG = "</head>";

export const GUI_SIDEBAR_VERSION_STYLE_ID = "ocx-install-local-sidebar-version";
export const GUI_SIDEBAR_VERSION_RULE = "@media (min-width:761px){.sidebar-github-row{flex-wrap:wrap;row-gap:0}.sidebar-github-row>.sidebar-github-actions{margin-left:auto}.sidebar-github-row>.sidebar-version{order:2;flex:0 0 100%;margin-top:-3px;padding:0 0 2px 35px;line-height:1.3;overflow:visible;text-overflow:clip;white-space:normal;overflow-wrap:anywhere}}";
export const GUI_SIDEBAR_VERSION_PATCH = `<style id="${GUI_SIDEBAR_VERSION_STYLE_ID}">/* install-local: sidebar version */${GUI_SIDEBAR_VERSION_RULE}</style>`;

const GUI_SIDEBAR_VERSION_MARKER = `id="${GUI_SIDEBAR_VERSION_STYLE_ID}"`;

function assertRegularEntry(
  targetPath: string,
  kind: "directory" | "file",
  missingMessage: string,
  invalidMessage: string,
): void {
  let stat: Stats;
  try {
    stat = lstatSync(targetPath);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "ENOENT") {
      throw new Error(missingMessage);
    }
    throw error;
  }
  const matchesKind = kind === "directory" ? stat.isDirectory() : stat.isFile();
  if (!matchesKind || stat.isSymbolicLink()) {
    throw new Error(invalidMessage);
  }
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const found = haystack.indexOf(needle, offset);
    if (found === -1) return count;
    count += 1;
    offset = found + needle.length;
  }
}

function readValidatedGuiIndexHtml(distDir: string, label: string): {
  indexPath: string;
  html: string;
  headCloseIdx: number;
} {
  assertRegularEntry(distDir, "directory", `${label} not found`, `${label} must be a regular directory`);
  const indexPath = join(distDir, "index.html");
  assertRegularEntry(
    indexPath,
    "file",
    `${label}/index.html not found`,
    `${label}/index.html must be a regular file`,
  );
  const html = readFileSync(indexPath, "utf8");
  const headCloseIdx = html.indexOf(HEAD_CLOSE_TAG);
  if (headCloseIdx === -1) {
    throw new Error(`${label}/index.html is missing ${HEAD_CLOSE_TAG}`);
  }
  if (html.lastIndexOf(HEAD_CLOSE_TAG) !== headCloseIdx) {
    throw new Error(`${label}/index.html contains multiple ${HEAD_CLOSE_TAG} tags`);
  }
  return { indexPath, html, headCloseIdx };
}

function hasValidSidebarVersionPatch(html: string): boolean {
  return countOccurrences(html, GUI_SIDEBAR_VERSION_MARKER) === 1
    && countOccurrences(html, GUI_SIDEBAR_VERSION_PATCH) === 1
    && html.includes(`${GUI_SIDEBAR_VERSION_PATCH}${HEAD_CLOSE_TAG}`);
}

export function patchBuiltGuiSidebarVersion(
  distDir = join(root, "gui", "dist"),
  label = "built gui/dist",
): void {
  const { indexPath, html, headCloseIdx } = readValidatedGuiIndexHtml(distDir, label);
  const markerCount = countOccurrences(html, GUI_SIDEBAR_VERSION_MARKER);
  if (markerCount > 0) {
    if (!hasValidSidebarVersionPatch(html)) {
      throw new Error(`${label}/index.html contains a misplaced or stale sidebar version patch`);
    }
  } else {
    const patched = html.slice(0, headCloseIdx) + GUI_SIDEBAR_VERSION_PATCH + html.slice(headCloseIdx);
    writeFileSync(indexPath, patched, "utf8");
  }
  assertGuiSidebarVersion(distDir, label);
}

export function assertGuiSidebarVersion(distDir: string, label = "gui/dist"): void {
  const { html } = readValidatedGuiIndexHtml(distDir, label);
  const markerCount = countOccurrences(html, GUI_SIDEBAR_VERSION_MARKER);
  if (markerCount === 0) {
    throw new Error(`${label}/index.html is missing the sidebar version patch`);
  }
  if (!hasValidSidebarVersionPatch(html)) {
    throw new Error(`${label}/index.html contains a misplaced or stale sidebar version patch`);
  }
}
