/**
 * Unwrap `:codex-annotation{index="N"}` directives trapped in single-line code spans on the routed
 * adapter path, while leaving fenced/indented code, multi-item spans, and native passthrough intact.
 */

/** The one directive the client both injects in its instructions and renders as a chip. */
const DIRECTIVE_HEAD = ':codex-annotation{index="';

/** A complete directive body: the head, a canonical decimal index, and the closing brace. */
const COMPLETE_DIRECTIVE = /^:codex-annotation\{index="([1-9][0-9]*)"\}$/;

/** The character that opens and closes a code span. */
const BACKTICK = "`";

/** Opening fence (3+ fence chars, <=3 spaces indent); tail after run checks backtick info strings. */
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})([^\n]*)/;

/** An opening fence behind a list marker, which is how a fence inside a bullet or step opens. */
const FENCE_OPEN_AFTER_MARKER = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(`{3,}|~{3,})([^\n]*)/;

/** A line of fence characters only, which is how a fence of that character closes. */
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?\n?$/;

/** Max span length considered and max tail withheld per line so streaming work stays bounded. */
const MAX_HELD_TAIL = 4_096;

type DirectiveMatch = "full" | "prefix" | "no";

interface LineScan {
  /** Text of this line that is final and can be emitted now. */
  text: string;
  /** Offset in the scanned text where the withheld tail starts, or -1 when nothing is held. */
  heldFrom: number;
  /** True when the tail passed the hold bound and the rest of the line must not be scanned. */
  sealed: boolean;
}

function isCanonicalIndex(digits: string): boolean {
  // The client converts the raw attribute and requires String(number) === raw, so a zero, a
  // leading zero, and a value past Number.MAX_SAFE_INTEGER all fail its chip builder. Those
  // bodies stay in their code span: unwrapping them would show a directive the client then
  // refuses to render.
  return /^[1-9][0-9]*$/.test(digits) && Number.isSafeInteger(Number(digits));
}

/** Classify a code-span body as a complete directive, valid prefix, or non-match. */
function classifyDirective(body: string): DirectiveMatch {
  const complete = COMPLETE_DIRECTIVE.exec(body);
  if (complete) return isCanonicalIndex(complete[1]) ? "full" : "no";
  if (DIRECTIVE_HEAD.startsWith(body)) return "prefix";
  if (!body.startsWith(DIRECTIVE_HEAD)) return "no";
  const rest = body.slice(DIRECTIVE_HEAD.length);
  const digits = rest.endsWith('"') ? rest.slice(0, -1) : rest;
  return isCanonicalIndex(digits) ? "prefix" : "no";
}

/** Length of an unescaped backtick run at `at`, or 0 otherwise. */
function backtickRunAt(line: string, at: number): number {
  if (line[at] !== BACKTICK || line[at - 1] === "\\") return 0;
  let end = at;
  while (line[end] === BACKTICK) end += 1;
  return end - at;
}

/** Start of the next run of exactly `length` backticks at or after `from`, or -1. */
function nextClosingRun(line: string, from: number, length: number): number {
  let i = from;
  while (i < line.length) {
    const run = backtickRunAt(line, i);
    if (run === 0) {
      i += 1;
      continue;
    }
    if (run === length) return i;
    i += run;
  }
  return -1;
}

/** Trim trailing backticks/backslashes whose meaning can change once the next delta arrives. */
function dropTrailingContext(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === BACKTICK || text[end - 1] === "\\")) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

/** Strip block-quote prefixes for fence/code classification without altering emitted text. */
function stripQuotePrefix(line: string): string {
  let at = 0;
  while (at < line.length) {
    const start = at;
    let spaces = 0;
    while (spaces < 3 && line[at] === " ") {
      at += 1;
      spaces += 1;
    }
    if (line[at] !== ">") {
      at = start;
      break;
    }
    at += 1;
    if (line[at] === " ") at += 1;
  }
  return line.slice(at);
}

/** True for indented code (4+ spaces or tab); safe bias leaves list continuations wrapped. */
function isIndentedCode(line: string): boolean {
  return /^(?: {4,}|\t)\S/.test(stripQuotePrefix(line));
}

/** Unwrap single-line annotation directive code spans, holding open runs when allowed. */
function scanLine(line: string, allowHold: boolean): LineScan {
  let out = "";
  let i = 0;
  while (i < line.length) {
    const run = backtickRunAt(line, i);
    if (run === 0) {
      out += line[i];
      i += 1;
      continue;
    }
    const close = nextClosingRun(line, i + run, run);
    if (close === -1 || close - i > MAX_HELD_TAIL) {
      if (allowHold && close === -1 && line.length - i <= MAX_HELD_TAIL) {
        // Nothing closes the run yet and the tail is still short enough to hold for the rest of
        // the line. Past the bound the run cannot become a directive span either way.
        return { text: out, heldFrom: i, sealed: false };
      }
      out += line.slice(i);
      return { text: out, heldFrom: -1, sealed: allowHold };
    }
    const body = line.slice(i + run, close);
    out += classifyDirective(body) === "full" ? body : line.slice(i, close + run);
    i = close + run;
  }
  return { text: out, heldFrom: -1, sealed: false };
}

interface LineProcessor {
  /** Read one whole line, updating fence state, and return the line as it should be emitted. */
  process(line: string): string;
  /** True while a fenced block is open. Only a whole line can change this. */
  inFence(): boolean;
}

function createLineProcessor(): LineProcessor {
  let fenceChar = "";
  let fenceLength = 0;
  return {
    process(line: string): string {
      const content = stripQuotePrefix(line);
      if (fenceChar) {
        const close = FENCE_CLOSE.exec(content);
        if (close && close[1][0] === fenceChar && close[1].length >= fenceLength) {
          fenceChar = "";
          fenceLength = 0;
        }
        return line;
      }
      // A line the client indents into a code block is not scanned for spans at all.
      if (isIndentedCode(line)) return line;
      const open = FENCE_OPEN.exec(content) ?? FENCE_OPEN_AFTER_MARKER.exec(content);
      if (open && (open[1][0] !== BACKTICK || !open[2].includes(BACKTICK))) {
        fenceChar = open[1][0];
        fenceLength = open[1].length;
        return line;
      }
      return scanLine(line, false).text;
    },
    inFence(): boolean {
      return fenceChar !== "";
    },
  };
}

/** Remove code spans around annotation directives across a full message, respecting fences. */
export function stripAnnotationDirectiveCodeSpans(text: string): string {
  if (!text.includes(BACKTICK)) return text;
  const lines = createLineProcessor();
  let out = "";
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline + 1;
    out += lines.process(text.slice(start, end));
    start = end;
  }
  return out;
}

export interface AnnotationDirectiveCodeSpanFilter {
  /** Feed one streaming delta; returns the portion safe to emit now. */
  push(delta: string): string;
  /** Release anything still held when the message closes. */
  flush(): string;
}

/**
 * Streaming filter emitting settled prefixes and holding open or trailing-delimiter spans so
 * `push` + `flush` matches `stripAnnotationDirectiveCodeSpans`.
 */
export function createAnnotationDirectiveCodeSpanFilter(): AnnotationDirectiveCodeSpanFilter {
  const lines = createLineProcessor();
  /** The current line, including the part already emitted. */
  let line = "";
  /** Input offset in `line` that is settled: everything before it was emitted. */
  let decided = 0;
  /** Output characters emitted for `line` so far, so the closing read can skip them. */
  let written = 0;
  /** The line passed the hold bound, so the rest of it is not scanned any more. */
  let sealed = false;

  /** Read the finished line once more and return only the part that is still unemitted. */
  const closeLine = (): string => {
    const tail = lines.process(line).slice(written);
    line = "";
    decided = 0;
    written = 0;
    sealed = false;
    return tail;
  };

  return {
    push(delta: string): string {
      let out = "";
      let rest = delta;
      while (rest.length > 0) {
        const newline = rest.indexOf("\n");
        if (newline === -1) {
          line += rest;
          if (sealed) break;
          if (lines.inFence() || isIndentedCode(line)) {
            // Fence content and indented code come out verbatim, so the rest needs no scan.
            const verbatim = line.slice(decided);
            out += verbatim;
            written += verbatim.length;
            decided = line.length;
            sealed = true;
            break;
          }
          const pending = dropTrailingContext(line.slice(decided));
          const scan = scanLine(pending, true);
          out += scan.text;
          written += scan.text.length;
          decided += scan.heldFrom === -1 ? pending.length : scan.heldFrom;
          sealed = scan.sealed;
          break;
        }
        line += rest.slice(0, newline + 1);
        rest = rest.slice(newline + 1);
        out += closeLine();
      }
      return out;
    },
    flush(): string {
      return line.length === 0 ? "" : closeLine();
    },
  };
}
