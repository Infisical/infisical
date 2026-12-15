// Below this, a value is too short to mask without turning common text into redactions. Matches the gateway run-log
// masker's threshold so the plan and state summaries hide exactly the values the log does.
export const MIN_MASKABLE_LENGTH = 4;

const HEREDOC_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;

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

// The text between every pair of quotes, escapes left as written. A value is user input of up to
// IAC_VARIABLE_MAX_VALUE_BYTES, so this is one pass: a quote left open means no quote after it closes either.
const quotedMembersOf = (value: string): string[] => {
  const members: string[] = [];
  for (let open = value.indexOf('"'); open !== -1;) {
    let at = open + 1;
    while (at < value.length && value[at] !== '"') at += value[at] === "\\" ? 2 : 1;
    if (at >= value.length) break;
    members.push(value.slice(open + 1, at));
    open = value.indexOf('"', at + 1);
  }
  return members;
};

const isSpaceOrTab = (char: string) => char === " " || char === "\t";

const trimSpacesAndTabs = (text: string) => {
  let start = 0;
  let end = text.length;
  while (start < end && isSpaceOrTab(text[start])) start += 1;
  while (end > start && isSpaceOrTab(text[end - 1])) end -= 1;
  return text.slice(start, end);
};

const indentOf = (line: string) => {
  let width = 0;
  while (width < line.length && isSpaceOrTab(line[width])) width += 1;
  return width;
};

// Every heredoc, from a line ending in `<<ID` or `<<-ID` to the next line holding only ID. Each closing line is found
// through an index of the lines, never by scanning ahead, so a value full of heredocs that never close stays linear.
// A heredoc's string ends in a newline, which the engine drops when it prints the value as a heredoc again, so both
// forms are returned.
const heredocsOf = (value: string): string[] => {
  const lines = value.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const linesByText = new Map<string, number[]>();
  lines.forEach((line, index) => {
    const text = trimSpacesAndTabs(line);
    const indexes = linesByText.get(text);
    if (indexes) indexes.push(index);
    else linesByText.set(text, [index]);
  });
  const nextLineHolding = (text: string, after: number) => {
    const indexes = linesByText.get(text);
    if (!indexes) return -1;
    let low = 0;
    let high = indexes.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (indexes[middle] <= after) low = middle + 1;
      else high = middle;
    }
    return low < indexes.length ? indexes[low] : -1;
  };

  const found: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const opener = line.lastIndexOf("<<");
    const indented = line[opener + 2] === "-";
    const identifier = opener === -1 ? "" : line.slice(opener + (indented ? 3 : 2));
    const closer = HEREDOC_IDENTIFIER.test(identifier) ? nextLineHolding(identifier, index) : -1;
    if (closer !== -1) {
      const body = lines.slice(index + 1, closer);
      if (indented) {
        let strip = -1;
        for (const bodyLine of body) {
          if (trimSpacesAndTabs(bodyLine) && (strip === -1 || indentOf(bodyLine) < strip)) strip = indentOf(bodyLine);
        }
        for (let at = 0; at < body.length; at += 1) {
          body[at] = body[at].length >= strip ? body[at].slice(Math.max(strip, 0)) : trimSpacesAndTabs(body[at]);
        }
      }
      const content = unescapeTemplateMarkers(body.join("\n"));
      found.push(`${content}\n`, content);
      index = closer;
    }
  }
  return found;
};

// Every string worth masking for one sensitive variable: the value itself and, for an HCL value, the strings it is
// written with (quoted members and heredocs, raw and decoded), which the engine prints on their own. Interpolations
// are evaluated by the engine and cannot be predicted here. Mirrors the gateway masker (sensitiveStringsOf in the
// CLI) so a value hidden in the log is hidden in the plan and state summaries too.
export const sensitiveStringsOf = (value: string, isHcl: boolean): string[] => {
  const candidates = [value];
  if (isHcl) {
    for (const inner of quotedMembersOf(value)) {
      candidates.push(inner);
      const decoded = decodeHclQuoted(inner);
      if (decoded !== undefined) candidates.push(decoded);
    }
    for (const heredoc of heredocsOf(value)) candidates.push(heredoc);
  }
  return [...new Set(candidates.filter((candidate) => candidate.length >= MIN_MASKABLE_LENGTH))];
};
