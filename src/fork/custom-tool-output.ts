/** Wire-safe custom tool result lowering for this relay fork. */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isTextOrRefusalPart(part: Record<string, unknown>): boolean {
  return (
    (part.type === undefined || part.type === "text" || part.type === "input_text" || part.type === "output_text")
    && typeof part.text === "string"
  ) || (part.type === "refusal" && typeof part.refusal === "string");
}

/** Lower text-only custom tool outputs to strings while preserving non-text structured parts. */
export function lowerCustomToolOutput(output: unknown): string | unknown[] {
  if (typeof output === "string") return output;
  if (!Array.isArray(output)) return JSON.stringify(output) ?? "";
  if (output.some(part => isPlainObject(part) && !isTextOrRefusalPart(part))) {
    return output;
  }
  const text = output.map(part => {
    if (!isPlainObject(part)) return "";
    if (typeof part.text === "string") return part.text;
    if (part.type === "refusal" && typeof part.refusal === "string") return part.refusal;
    return "";
  }).filter(Boolean).join("\n");
  return text || JSON.stringify(output);
}
