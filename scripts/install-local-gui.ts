import {
  appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { INSTALL_LOCAL_REPO_ROOT, pathIsContained, renameWithRetry } from "./install-local-discovery";
import { GUI_SIDEBAR_VERSION_PATCH, assertGuiSidebarVersion } from "./install-local-gui-patch";

const GUI_FONT_STACK = '--font-ui:"OpenAI Sans", "Noto Sans SC", "Microsoft YaHei UI"';
const GUI_FONT_DECLARATION = /--font-ui:(?:"OpenAI Sans"[^;}]*|"Geist Variable",\s*"Wanted Sans Variable",\s*-apple-system,\s*BlinkMacSystemFont,\s*"Segoe UI",\s*system-ui,\s*sans-serif(?=[;}]))/g;
const ANY_GUI_FONT_DECLARATION = /--font-ui:[^;}]*/g;
const GUI_LOGS_SCROLL_RULE = ".logs-table-wrap{position:relative}";
const GUI_LOGS_SCROLL_PATCH = `\n/* install-local: logs scroll */\n${GUI_LOGS_SCROLL_RULE}\n`;
const GUI_LOGS_TABLE_RULE = /(?:^|[{}])\s*\.logs-table-wrap\s*\{/;

export const GUI_FINGERPRINT_CACHE_SCHEMA = 1;
const GUI_FINGERPRINT_CACHE_REL = join(".tmp", "install-local-gui-fingerprint.json");
const GUI_INPUT_EXCLUDED_NAMES = new Set(["node_modules", "dist", ".vite", "dist-ssr", ".DS_Store", "Thumbs.db"]);
const GUI_DIST_EXCLUDED_NAMES = new Set([".DS_Store", "Thumbs.db"]);
const GUI_FINGERPRINT_HEX = /^[0-9a-f]{64}$/;

const GUI_SOURCE_TRANSPILERS: Record<string, Bun.Transpiler> = {
  ".ts": new Bun.Transpiler({ loader: "ts" }),
  ".mts": new Bun.Transpiler({ loader: "ts" }),
  ".cts": new Bun.Transpiler({ loader: "ts" }),
  ".tsx": new Bun.Transpiler({ loader: "tsx" }),
  ".js": new Bun.Transpiler({ loader: "js" }),
  ".mjs": new Bun.Transpiler({ loader: "js" }),
  ".cjs": new Bun.Transpiler({ loader: "js" }),
  ".jsx": new Bun.Transpiler({ loader: "jsx" }),
};

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "typeof", "in", "of", "case", "throw", "yield", "await", "new", "delete", "void", "else", "do",
]);

type GuiFingerprintCache = Readonly<{
  schema: 1;
  inputFingerprint: string;
  distFingerprint: string;
}>;

export function patchBuiltGuiFontStack(
  assetsDir = join(INSTALL_LOCAL_REPO_ROOT, "gui", "dist", "assets"),
): { files: number; replacements: number } {
  if (!existsSync(assetsDir)) {
    throw new Error("built GUI assets directory not found: gui/dist/assets");
  }
  const assetsStat = lstatSync(assetsDir);
  if (!assetsStat.isDirectory() || assetsStat.isSymbolicLink()) {
    throw new Error("built GUI assets path must be a regular directory: gui/dist/assets");
  }
  let files = 0;
  let replacements = 0;
  for (const entry of readdirSync(assetsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".css")) continue;
    const cssPath = join(assetsDir, entry.name);
    const css = readFileSync(cssPath, "utf8");
    const matches = css.match(GUI_FONT_DECLARATION);
    if (!matches?.length) continue;
    const patched = css.replace(GUI_FONT_DECLARATION, GUI_FONT_STACK);
    writeFileSync(cssPath, patched, "utf8");
    files += 1;
    replacements += matches.length;
  }
  if (files === 0) throw new Error("built GUI CSS contains no --font-ui declaration to patch");
  assertGuiFontStack(assetsDir, "built gui/dist/assets");
  return { files, replacements };
}

export function assertGuiFontStack(assetsDir: string, label = "gui/dist/assets"): void {
  if (!existsSync(assetsDir)) throw new Error(`${label} not found`);
  const assetsStat = lstatSync(assetsDir);
  if (!assetsStat.isDirectory() || assetsStat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular directory`);
  }
  let declarations = 0;
  for (const entry of readdirSync(assetsDir, { withFileTypes: true })) {
    if (!entry.name.endsWith(".css")) continue;
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`${label} contains a non-regular CSS entry`);
    }
    const cssPath = join(assetsDir, entry.name);
    const css = readFileSync(cssPath, "utf8");
    const found = css.match(ANY_GUI_FONT_DECLARATION) ?? [];
    declarations += found.length;
    if (found.some(declaration => declaration !== GUI_FONT_STACK)) {
      throw new Error(`${label} contains a non-canonical --font-ui declaration`);
    }
  }
  if (declarations === 0) throw new Error(`${label} contains no --font-ui declaration`);
}

function guiLogsScrollTargets(assetsDir: string, label: string): { path: string; css: string }[] {
  if (!existsSync(assetsDir)) throw new Error(`${label} not found`);
  const assetsStat = lstatSync(assetsDir);
  if (!assetsStat.isDirectory() || assetsStat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular directory`);
  }
  const targets: { path: string; css: string }[] = [];
  for (const entry of readdirSync(assetsDir, { withFileTypes: true })) {
    if (!entry.name.endsWith(".css")) continue;
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`${label} contains a non-regular CSS entry`);
    }
    const path = join(assetsDir, entry.name);
    const css = readFileSync(path, "utf8");
    if (GUI_LOGS_TABLE_RULE.test(css.split(GUI_LOGS_SCROLL_PATCH).join(""))) targets.push({ path, css });
  }
  if (targets.length === 0) throw new Error(`${label} contains no .logs-table-wrap declaration`);
  return targets;
}

export function patchBuiltGuiLogsScroll(
  assetsDir = join(INSTALL_LOCAL_REPO_ROOT, "gui", "dist", "assets"),
  label = "built gui/dist/assets",
): void {
  const targets = guiLogsScrollTargets(assetsDir, label);
  for (const { css } of targets) {
    if (css.includes(GUI_LOGS_SCROLL_PATCH) && (!css.endsWith(GUI_LOGS_SCROLL_PATCH)
      || css.indexOf(GUI_LOGS_SCROLL_PATCH) !== css.lastIndexOf(GUI_LOGS_SCROLL_PATCH))) {
      throw new Error(`${label} contains a misplaced logs table scroll patch`);
    }
  }
  for (const { path, css } of targets) {
    if (!css.trimEnd().endsWith(GUI_LOGS_SCROLL_RULE)) appendFileSync(path, GUI_LOGS_SCROLL_PATCH, "utf8");
  }
  assertGuiLogsScroll(assetsDir, label);
}

export function assertGuiLogsScroll(assetsDir: string, label = "gui/dist/assets"): void {
  for (const { css } of guiLogsScrollTargets(assetsDir, label)) {
    if (!css.trimEnd().endsWith(GUI_LOGS_SCROLL_RULE)
      || (css.includes(GUI_LOGS_SCROLL_PATCH) && (!css.endsWith(GUI_LOGS_SCROLL_PATCH)
        || css.indexOf(GUI_LOGS_SCROLL_PATCH) !== css.lastIndexOf(GUI_LOGS_SCROLL_PATCH)))) {
      throw new Error(`${label} is missing the logs table scroll patch at the end of a target CSS file`);
    }
  }
}

function isRegularDirectoryPath(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  const stat = lstatSync(dirPath);
  return stat.isDirectory() && !stat.isSymbolicLink();
}

function collectSortedRegularFiles(
  baseDir: string,
  excludedNames: ReadonlySet<string>,
): Array<{ rel: string; path: string }> {
  if (!isRegularDirectoryPath(baseDir)) {
    throw new Error(`expected regular directory: ${basename(baseDir)}`);
  }
  const files: Array<{ rel: string; path: string }> = [];
  const walk = (currentDir: string): void => {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      if (excludedNames.has(entry.name)) continue;
      const fullPath = join(currentDir, entry.name);
      let isLink = entry.isSymbolicLink();
      let isDir = !isLink && entry.isDirectory();
      let isFile = !isLink && !isDir && entry.isFile();
      if ((!isLink && isDir && process.platform === "win32") || (!isLink && !isDir && !isFile)) {
        const stat = lstatSync(fullPath);
        isLink = stat.isSymbolicLink();
        isDir = !isLink && stat.isDirectory();
        isFile = !isLink && !isDir && stat.isFile();
      }
      if (isLink) throw new Error(`unexpected symlink in fingerprinted tree: ${entry.name}`);
      if (isDir) {
        walk(fullPath);
      } else if (isFile) {
        files.push({ rel: relative(baseDir, fullPath).replaceAll("\\", "/"), path: fullPath });
      } else {
        throw new Error(`unexpected non-regular entry in fingerprinted tree: ${entry.name}`);
      }
    }
  };
  walk(baseDir);
  files.sort((left, right) => (left.rel < right.rel ? -1 : left.rel > right.rel ? 1 : 0));
  return files;
}

type LexToken = { kind: "id" | "punct" | "str" | "other"; value: string };
type SpecifierScanState = {
  code: string;
  index: number;
  prev3: LexToken | null;
  prev2: LexToken | null;
  prev1: LexToken | null;
  canStartRegex: boolean;
  templateBraceDepths: number[];
  specifiers: string[];
};

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function pushScanToken(state: SpecifierScanState, token: LexToken, regexAfter: boolean): void {
  if (token.kind === "str" && token.value.startsWith(".")) {
    const fromImportExport = state.prev1?.kind === "id" && state.prev1.value === "from"
      && !(state.prev2?.kind === "punct" && state.prev2.value === ".");
    const bareImport = state.prev1?.kind === "id" && state.prev1.value === "import"
      && !(state.prev2?.kind === "punct" && state.prev2.value === ".");
    const callImport = state.prev1?.kind === "punct" && state.prev1.value === "("
      && state.prev2?.kind === "id" && state.prev2.value === "import"
      && !(state.prev3?.kind === "punct" && state.prev3.value === ".");
    if (fromImportExport || bareImport || callImport) {
      state.specifiers.push(token.value);
    }
  }
  state.prev3 = state.prev2;
  state.prev2 = state.prev1;
  state.prev1 = token;
  state.canStartRegex = regexAfter;
}

function skipTemplateTail(state: SpecifierScanState): void {
  const { code } = state;
  const n = code.length;
  while (state.index < n) {
    const ch = code.charCodeAt(state.index);
    if (ch === 92) { state.index += 2; continue; }
    if (ch === 96) {
      state.index += 1;
      pushScanToken(state, { kind: "other", value: "`" }, false);
      return;
    }
    if (ch === 36 && state.index + 1 < n && code.charCodeAt(state.index + 1) === 123) {
      state.index += 2;
      state.templateBraceDepths.push(0);
      pushScanToken(state, { kind: "punct", value: "${" }, true);
      return;
    }
    state.index += 1;
  }
}

function scanSlashOrComment(state: SpecifierScanState): void {
  const { code } = state;
  const n = code.length;
  const next = state.index + 1 < n ? code.charCodeAt(state.index + 1) : 0;
  if (next === 47) {
    state.index += 2;
    while (state.index < n && code.charCodeAt(state.index) !== 10 && code.charCodeAt(state.index) !== 13) state.index += 1;
    return;
  }
  if (next === 42) {
    state.index += 2;
    while (state.index + 1 < n && !(code.charCodeAt(state.index) === 42 && code.charCodeAt(state.index + 1) === 47)) state.index += 1;
    state.index = Math.min(n, state.index + 2);
    return;
  }
  if (state.canStartRegex) {
    let j = state.index + 1;
    let inClass = false;
    let terminated = false;
    while (j < n) {
      const r = code.charCodeAt(j);
      if (r === 10 || r === 13) break;
      if (r === 92) { j += 2; continue; }
      if (r === 91) inClass = true;
      else if (r === 93) inClass = false;
      else if (r === 47 && !inClass) { j += 1; terminated = true; break; }
      j += 1;
    }
    if (terminated) {
      while (j < n && isIdentPart(code.charCodeAt(j))) j += 1;
      state.index = j;
      pushScanToken(state, { kind: "other", value: "/re/" }, false);
      return;
    }
  }
  state.index += 1;
  pushScanToken(state, { kind: "punct", value: "/" }, true);
}

function scanQuotedString(state: SpecifierScanState, quote: number): void {
  const { code } = state;
  const n = code.length;
  let j = state.index + 1;
  let value = "";
  let closed = false;
  while (j < n) {
    const s = code.charCodeAt(j);
    if (s === 10 || s === 13) break;
    if (s === 92) {
      if (j + 1 < n) { value += code[j + 1]!; j += 2; }
      else { j += 1; }
      continue;
    }
    if (s === quote) { j += 1; closed = true; break; }
    value += code[j]!;
    j += 1;
  }
  if (closed) {
    state.index = j;
    pushScanToken(state, { kind: "str", value }, false);
  } else {
    state.index += 1;
  }
}

/** Extract relative module specifiers from JS/TS source while skipping comments and unrelated literals. */
function scanRelativeModuleSpecifiers(code: string): string[] {
  const state: SpecifierScanState = {
    code, index: 0, prev3: null, prev2: null, prev1: null,
    canStartRegex: true, templateBraceDepths: [], specifiers: [],
  };
  const n = code.length;
  while (state.index < n) {
    const ch = code.charCodeAt(state.index);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11) {
      state.index += 1;
      continue;
    }
    if (ch === 47) { scanSlashOrComment(state); continue; }
    if (ch === 34 || ch === 39) { scanQuotedString(state, ch); continue; }
    if (ch === 96) { state.index += 1; skipTemplateTail(state); continue; }
    if (ch === 123) {
      if (state.templateBraceDepths.length > 0) {
        const last = state.templateBraceDepths.length - 1;
        state.templateBraceDepths[last] = state.templateBraceDepths[last]! + 1;
      }
      state.index += 1;
      pushScanToken(state, { kind: "punct", value: "{" }, true);
      continue;
    }
    if (ch === 125) {
      if (state.templateBraceDepths.length > 0) {
        const last = state.templateBraceDepths.length - 1;
        const depth = state.templateBraceDepths[last]!;
        if (depth === 0) {
          state.templateBraceDepths.pop();
          state.index += 1;
          skipTemplateTail(state);
          continue;
        }
        state.templateBraceDepths[last] = depth - 1;
      }
      state.index += 1;
      pushScanToken(state, { kind: "punct", value: "}" }, true);
      continue;
    }
    if (isIdentStart(ch)) {
      let j = state.index + 1;
      while (j < n && isIdentPart(code.charCodeAt(j))) j += 1;
      const word = code.slice(state.index, j);
      state.index = j;
      pushScanToken(state, { kind: "id", value: word }, REGEX_PRECEDING_KEYWORDS.has(word));
      continue;
    }
    if (ch >= 48 && ch <= 57) {
      let j = state.index + 1;
      while (j < n && (isIdentPart(code.charCodeAt(j)) || code.charCodeAt(j) === 46)) j += 1;
      state.index = j;
      pushScanToken(state, { kind: "other", value: "0" }, false);
      continue;
    }
    const punct = code[state.index]!;
    state.index += 1;
    pushScanToken(state, { kind: "punct", value: punct }, punct !== ")" && punct !== "]");
  }
  return state.specifiers;
}

function extractRelativeModuleSpecifiers(code: string, ext: string): string[] {
  const specifiers = new Set<string>();
  const transpiler = GUI_SOURCE_TRANSPILERS[ext];
  if (transpiler) {
    try {
      for (const imp of transpiler.scanImports(code)) {
        if (imp.path.startsWith(".")) specifiers.add(imp.path);
      }
    } catch {
      // Fall back to lexical extraction below when transpiler scanning fails.
    }
  }
  for (const specifier of scanRelativeModuleSpecifiers(code)) {
    specifiers.add(specifier);
  }
  return [...specifiers];
}

function resolveRelativeModuleFile(fromFile: string, specifier: string): string | null {
  const cleaned = specifier.split(/[?#]/, 1)[0] ?? "";
  if (!cleaned.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), cleaned);
  const candidates = [
    base,
    `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.cts`,
    `${base}.js`, `${base}.jsx`, `${base}.mjs`, `${base}.cjs`,
    join(base, "index.ts"), join(base, "index.tsx"), join(base, "index.mts"), join(base, "index.cts"),
    join(base, "index.js"), join(base, "index.jsx"), join(base, "index.mjs"), join(base, "index.cjs"),
  ];
  if (base.endsWith(".js")) {
    const stem = base.slice(0, -3);
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  } else if (base.endsWith(".jsx")) {
    const stem = base.slice(0, -4);
    candidates.push(`${stem}.tsx`, `${stem}.ts`);
  } else if (base.endsWith(".mjs")) {
    const stem = base.slice(0, -4);
    candidates.push(`${stem}.mts`, `${stem}.ts`);
  } else if (base.endsWith(".cjs")) {
    const stem = base.slice(0, -4);
    candidates.push(`${stem}.cts`, `${stem}.ts`);
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const stat = lstatSync(candidate);
    if (stat.isFile() && !stat.isSymbolicLink()) return candidate;
  }
  return null;
}

function collectGuiSharedSrcFiles(
  packageRoot: string,
  guiFiles?: ReadonlyArray<{ rel: string; path: string; contents?: Buffer }>,
): Array<{ rel: string; path: string }> {
  const srcRoot = join(packageRoot, "src");
  if (!isRegularDirectoryPath(srcRoot)) return [];
  const canonicalSrcRoot = realpathSync(srcRoot);
  const guiDir = join(packageRoot, "gui");
  const initialFiles = guiFiles ?? (
    isRegularDirectoryPath(guiDir)
      ? collectSortedRegularFiles(guiDir, GUI_INPUT_EXCLUDED_NAMES)
      : []
  );
  const queue: Array<{ path: string; text?: string }> = [];
  for (const file of initialFiles) {
    if (!file.rel.startsWith("src/")) continue;
    if (extname(file.path) in GUI_SOURCE_TRANSPILERS) {
      queue.push({
        path: file.path,
        ...("contents" in file && file.contents ? { text: file.contents.toString("utf8") } : {}),
      });
    }
  }
  const visited = new Set<string>();
  const shared = new Map<string, string>();
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (visited.has(current.path)) continue;
    visited.add(current.path);
    const ext = extname(current.path);
    if (!(ext in GUI_SOURCE_TRANSPILERS)) continue;
    let code: string;
    try { code = current.text ?? readFileSync(current.path, "utf8"); } catch { continue; }
    let canonicalCurrent: string | null = null;
    try { canonicalCurrent = realpathSync(current.path); } catch { canonicalCurrent = null; }
    const importerDir = dirname(canonicalCurrent ?? resolve(current.path));
    for (const specifier of extractRelativeModuleSpecifiers(code, ext)) {
      const cleaned = specifier.split(/[?#]/, 1)[0] ?? "";
      if (!cleaned.startsWith(".")) continue;
      const lexicalTarget = resolve(importerDir, cleaned);
      const insideSrcRoot = process.platform === "win32"
        ? lexicalTarget.toLowerCase() === canonicalSrcRoot.toLowerCase()
          || pathIsContained(canonicalSrcRoot.toLowerCase(), lexicalTarget.toLowerCase())
        : lexicalTarget === canonicalSrcRoot || pathIsContained(canonicalSrcRoot, lexicalTarget);
      if (!insideSrcRoot) continue;
      const target = resolveRelativeModuleFile(current.path, specifier);
      if (!target) continue;
      let canonicalTarget: string;
      try { canonicalTarget = realpathSync(target); } catch { continue; }
      if (!pathIsContained(canonicalSrcRoot, canonicalTarget)) continue;
      const rel = `src/${relative(canonicalSrcRoot, canonicalTarget).replaceAll("\\", "/")}`;
      if (!shared.has(rel)) {
        shared.set(rel, canonicalTarget);
        queue.push({ path: canonicalTarget });
      }
    }
  }
  return [...shared.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([rel, path]) => ({ rel, path }));
}

function computeGuiInputFingerprint(packageRoot = INSTALL_LOCAL_REPO_ROOT): string {
  const manifestRaw = readFileSync(join(packageRoot, "package.json"), "utf8");
  const manifest = JSON.parse(manifestRaw) as { version?: unknown; scripts?: Record<string, unknown> };
  const version = typeof manifest.version === "string" ? manifest.version : "";
  const buildGuiScript = typeof manifest.scripts?.["build:gui"] === "string" ? manifest.scripts["build:gui"] : "";
  const files = collectSortedRegularFiles(join(packageRoot, "gui"), GUI_INPUT_EXCLUDED_NAMES);
  const hash = createHash("sha256");
  hash.update(`schema:${GUI_FINGERPRINT_CACHE_SCHEMA}\0`);
  hash.update(`version:${version}\0`);
  hash.update(`build:gui:${buildGuiScript}\0`);
  hash.update(`font:${GUI_FONT_STACK}\0`);
  hash.update(`logs-scroll:${GUI_LOGS_SCROLL_RULE}\0`);
  hash.update(`sidebar-version:${GUI_SIDEBAR_VERSION_PATCH}\0`);

  const loadedGuiFiles: Array<{ rel: string; path: string; contents: Buffer }> = [];
  for (const file of files) {
    const contents = readFileSync(file.path);
    hash.update(`gui:${file.rel}\0${contents.length}\0`);
    hash.update(contents);
    hash.update("\0");
    if (file.rel.startsWith("src/")) {
      loadedGuiFiles.push({ rel: file.rel, path: file.path, contents });
    }
  }
  for (const shared of collectGuiSharedSrcFiles(packageRoot, loadedGuiFiles)) {
    const contents = readFileSync(shared.path);
    hash.update(`src:${shared.rel}\0${contents.length}\0`);
    hash.update(contents);
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function computeGuiDistFingerprint(packageRoot = INSTALL_LOCAL_REPO_ROOT): string | null {
  const distDir = join(packageRoot, "gui", "dist");
  if (!isRegularDirectoryPath(distDir)) return null;
  let files: Array<{ rel: string; path: string }>;
  try {
    files = collectSortedRegularFiles(distDir, GUI_DIST_EXCLUDED_NAMES);
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  const hash = createHash("sha256");
  hash.update(`schema:${GUI_FINGERPRINT_CACHE_SCHEMA}\0`);
  for (const file of files) {
    const contents = readFileSync(file.path);
    hash.update(`dist:${file.rel}\0${contents.length}\0`);
    hash.update(contents);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function guiFingerprintCachePath(packageRoot = INSTALL_LOCAL_REPO_ROOT): string {
  return join(packageRoot, GUI_FINGERPRINT_CACHE_REL);
}

function readGuiFingerprintCache(packageRoot = INSTALL_LOCAL_REPO_ROOT): GuiFingerprintCache | null {
  const cachePath = guiFingerprintCachePath(packageRoot);
  if (!existsSync(cachePath)) return null;
  try {
    const stat = lstatSync(cachePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.schema !== GUI_FINGERPRINT_CACHE_SCHEMA) return null;
    if (typeof parsed.inputFingerprint !== "string" || !GUI_FINGERPRINT_HEX.test(parsed.inputFingerprint)) return null;
    if (typeof parsed.distFingerprint !== "string" || !GUI_FINGERPRINT_HEX.test(parsed.distFingerprint)) return null;
    return {
      schema: GUI_FINGERPRINT_CACHE_SCHEMA,
      inputFingerprint: parsed.inputFingerprint,
      distFingerprint: parsed.distFingerprint,
    };
  } catch {
    return null;
  }
}

export function writeGuiFingerprintCache(
  packageRoot: string,
  cache: GuiFingerprintCache,
  options: { renameSync?: typeof renameSync } = {},
): void {
  if (cache.schema !== GUI_FINGERPRINT_CACHE_SCHEMA
    || !GUI_FINGERPRINT_HEX.test(cache.inputFingerprint)
    || !GUI_FINGERPRINT_HEX.test(cache.distFingerprint)) {
    throw new Error("invalid GUI fingerprint cache payload");
  }
  const cachePath = guiFingerprintCachePath(packageRoot);
  mkdirSync(dirname(cachePath), { recursive: true });
  const payload = `${JSON.stringify({
    schema: cache.schema,
    inputFingerprint: cache.inputFingerprint,
    distFingerprint: cache.distFingerprint,
  }, null, 2)}\n`;
  const temporary = `${cachePath}.ocx.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
    try { chmodSync(temporary, 0o600); } catch { /* Windows projection is best effort. */ }
    renameWithRetry(temporary, cachePath, options.renameSync);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

export function canSkipGuiBuild(
  packageRoot: string,
  forceGui: boolean,
): { skip: boolean; inputFingerprint: string } {
  const inputFingerprint = computeGuiInputFingerprint(packageRoot);
  if (forceGui) return { skip: false, inputFingerprint };
  const cached = readGuiFingerprintCache(packageRoot);
  if (!cached || cached.inputFingerprint !== inputFingerprint) {
    return { skip: false, inputFingerprint };
  }
  const distFingerprint = computeGuiDistFingerprint(packageRoot);
  if (!distFingerprint || distFingerprint !== cached.distFingerprint) {
    return { skip: false, inputFingerprint };
  }
  try {
    assertGuiFontStack(join(packageRoot, "gui", "dist", "assets"), "cached gui/dist/assets");
    assertGuiLogsScroll(join(packageRoot, "gui", "dist", "assets"), "cached gui/dist/assets");
    assertGuiSidebarVersion(join(packageRoot, "gui", "dist"), "cached gui/dist");
  } catch {
    return { skip: false, inputFingerprint };
  }
  return { skip: true, inputFingerprint };
}
