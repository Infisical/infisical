// Below this, a value is too short to mask without turning common text into redactions. Matches the gateway run-log
// masker's threshold so the plan and state summaries hide exactly the values the log does.
export const MIN_MASKABLE_LENGTH = 4;

const HCL_QUOTED = /"((?:[^"\\]|\\.)*)"/g;
// A heredoc runs from `<<ID` or `<<-ID` to the first line holding only ID.
const HCL_HEREDOC = /<<(-?)([A-Za-z_][A-Za-z0-9_-]*)\r?\n([\s\S]*?)^[ \t]*\2[ \t]*\r?$/gm;

const HEX_DIGITS = "0123456789abcdefABCDEF";

const unescapeTemplateMarkers = (text: string) => text.replace(/([$%])\1\{/g, "$1{");

const decodeHclQuoted = (inner: string): string | undefined => {
  let decoded = "";
  for (let at = 0; at < inner.length; at += 1) {
    const char = inner[at];
    if (char === "\\") {
      const next = inner[at + 1];
      const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };
      if (next in simple) {
        decoded += simple[next];
        at += 1;
      } else if (next === "u" || next === "U") {
        const width = next === "u" ? 4 : 8;
        const hex = inner.slice(at + 2, at + 2 + width);
        if (hex.length !== width || ![...hex].every((digit) => HEX_DIGITS.includes(digit))) return undefined;
        const codePoint = parseInt(hex, 16);
        if (codePoint > 0x10ffff) return undefined;
        decoded += String.fromCodePoint(codePoint);
        at += 1 + width;
      } else {
        return undefined;
      }
    } else if ((char === "$" || char === "%") && inner[at + 1] === char && inner[at + 2] === "{") {
      decoded += `${char}{`;
      at += 2;
    } else {
      decoded += char;
    }
  }
  return decoded;
};

// A heredoc's string ends in a newline, which the engine drops when it prints the value as a heredoc again, so both
// forms are returned.
const decodeHeredoc = (indented: boolean, body: string): string[] => {
  const lines = body.replace(/\r?\n$/, "").split(/\r?\n/);
  if (indented) {
    const widths = lines.filter((line) => line.trim()).map((line) => line.length - line.trimStart().length);
    const strip = widths.length ? Math.min(...widths) : 0;
    for (let index = 0; index < lines.length; index += 1) lines[index] = lines[index].slice(strip);
  }
  const content = unescapeTemplateMarkers(lines.join("\n"));
  return [`${content}\n`, content];
};

// Every string worth masking for one sensitive variable: the value itself and, for an HCL value, the strings it is
// written with (quoted members and heredocs, raw and decoded), which the engine prints on their own. Interpolations
// are evaluated by the engine and cannot be predicted here. Mirrors the gateway masker (sensitiveStringsOf in the
// CLI) so a value hidden in the log is hidden in the plan and state summaries too.
export const sensitiveStringsOf = (value: string, isHcl: boolean): string[] => {
  const candidates = [value];
  if (isHcl) {
    for (const [, inner] of value.matchAll(HCL_QUOTED)) {
      candidates.push(inner);
      const decoded = decodeHclQuoted(inner);
      if (decoded !== undefined) candidates.push(decoded);
    }
    for (const [, indent, , body] of value.matchAll(HCL_HEREDOC)) {
      candidates.push(...decodeHeredoc(indent === "-", body));
    }
  }
  return [...new Set(candidates.filter((candidate) => candidate.length >= MIN_MASKABLE_LENGTH))];
};
