/** Exact JSON number parsing and rate-limit quota frame sanitization for model conversion responses. */

import { normalizeSafeResponseHeader } from "../server/safe-response-headers";
import { CodexWsMetadata } from "../server/responses/codex-ws-metadata";

type RecordValue = Record<string, unknown>;
type Decimal = { negative: boolean; digits: string; exponent: number };

export const jsonNumbers = JSON as typeof JSON & {
  rawJSON?: (text: string) => unknown;
  isRawJSON?: (value: unknown) => boolean;
};

function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function rawNumber(value: unknown): string | undefined {
  if (!jsonNumbers.isRawJSON?.(value) || !record(value) || typeof value.rawJSON !== "string") return undefined;
  return value.rawJSON;
}

export function decimal(source: string): Decimal | undefined {
  if (source.length > 256) return undefined;
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!match || (match[4]?.replace(/^[+-]/, "").length ?? 0) > 6) return undefined;
  let digits = (match[2]! + (match[3] ?? "")).replace(/^0+/, "");
  if (!digits) return { negative: false, digits: "0", exponent: 0 };
  let exponent = Number(match[4] ?? "0") - (match[3]?.length ?? 0);
  while (digits.endsWith("0")) { digits = digits.slice(0, -1); exponent++; }
  return { negative: match[1] === "-", digits, exponent };
}

export function equalNumbers(left: string, right: string): boolean {
  const a = decimal(left), b = decimal(right);
  return a !== undefined && b !== undefined && a.negative === b.negative
    && a.digits === b.digits && a.exponent === b.exponent;
}

function validQuotaNumber(value: unknown, maximum: number, integer: boolean): boolean {
  const raw = rawNumber(value);
  const source = raw ?? (typeof value === "number" && Number.isFinite(value) ? JSON.stringify(value) : undefined);
  const parsed = source === undefined ? undefined : decimal(source);
  if (!parsed || parsed.negative || integer && parsed.exponent < 0) return false;
  if (parsed.digits === "0") return true;
  const limit = String(maximum);
  const order = parsed.digits.length + parsed.exponent;
  if (order !== limit.length) return order < limit.length;
  const leading = parsed.digits.slice(0, limit.length).padEnd(limit.length, "0");
  return leading < limit || leading === limit && !/[1-9]/.test(parsed.digits.slice(limit.length));
}

export function modelConversionTokenCount(value: unknown): number | undefined {
  if (!validQuotaNumber(value, Number.MAX_SAFE_INTEGER, true)) return undefined;
  return Number(rawNumber(value) ?? value);
}

export function rateLimitsFrame(value: RecordValue): RecordValue {
  let sourceLimits: RecordValue | undefined;
  let event: RecordValue = value;
  if (record(value.rate_limits)) {
    sourceLimits = value.rate_limits;
    const limits: RecordValue = { ...sourceLimits };
    for (const name of ["primary", "secondary"]) {
      const original = sourceLimits[name];
      if (!record(original)) continue;
      const window: RecordValue = { ...original };
      for (const [field, maximum, integer] of [["used_percent", 100, false], ["window_minutes", 1e7, true], ["reset_at", 1e11, true]] as const) {
        if (!Object.hasOwn(original, field)) continue;
        const entry = original[field];
        if (!validQuotaNumber(entry, maximum, integer)) throw new Error("Invalid rate limit quota number");
        window[field] = Number(rawNumber(entry) ?? entry);
      }
      limits[name] = window;
    }
    event = { ...value, rate_limits: limits };
  }
  const safe = new CodexWsMetadata().consume(event, 0);
  if (!safe) throw new Error("Invalid rate limits frame");
  const output = JSON.parse(safe) as RecordValue;
  if (sourceLimits && record(output.rate_limits)) {
    for (const name of ["primary", "secondary"]) {
      const original = sourceLimits[name], projected = output.rate_limits[name];
      if (!record(original) || !record(projected)) continue;
      for (const field of ["used_percent", "window_minutes", "reset_at"]) {
        if (Object.hasOwn(projected, field) && Object.hasOwn(original, field)) projected[field] = original[field];
      }
    }
  }
  const balance = record(value.credits) && typeof value.credits.balance === "string"
    ? normalizeSafeResponseHeader("x-codex-credits-balance", value.credits.balance) : undefined;
  if (balance !== undefined && record(output.credits)) output.credits.balance = balance;
  return output;
}
