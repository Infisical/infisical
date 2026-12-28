import RE2 from "re2";

import { scanJsonElements } from "./mcp-json-scan";
import { findCardNumbers } from "./mcp-mask-card-numbers";
import { McpMaskPattern, TMaskSpan } from "./mcp-mask-pattern";
import {
  MCP_MASKED_JSON_VALUE,
  MCP_MASKED_VALUE,
  MCP_MASKING_MAX_JSON_DEPTH,
  MCP_MASKING_MAX_JSON_ELEMENTS,
  MCP_MASKING_MAX_MATCHES,
  MCP_MASKING_MAX_NESTED_JSON_STRINGS,
  MCP_MASKING_WITHHELD_REASONS
} from "./mcp-masking-constants";
import { JSON_RPC_ENVELOPE_KEYS, MCP_BODY_SHAPE, TMcpJsonShape } from "./mcp-masking-shape";
import { McpMaskingWithheldError } from "./mcp-masking-withheld-error";

export type TCompiledMcpMaskingRules = {
  patterns: McpMaskPattern[];
  // Every pattern, the card number patterns and the ruled key, so one search of a string says which can match it.
  prefilter: InstanceType<typeof RE2.Set> | null;
  cardNumberSetIndexes: ReadonlySet<number>;
  // Any JSON key rule written as a JSON key, in any case, as text that isn't JSON quotes it.
  ruledKey: McpMaskPattern | null;
  ruledKeySetIndex: number;
  // Lowercased, since keys are matched without case.
  jsonKeys: ReadonlySet<string>;
};

export type TMaskedText = { text: string; changed: boolean };

type TRawJson = { rawJSON: string };

type TFrame = {
  items?: unknown[];
  entries?: [string, unknown][];
  index: number;
  shape: TMcpJsonShape | undefined;
  depth: number;
};

// Node has these; the TypeScript lib in use doesn't declare them yet.
const rawJson = JSON as unknown as {
  rawJSON(text: string): TRawJson;
  isRawJSON(value: unknown): value is TRawJson;
};

// A plain round trip changes some numbers (12345678901234567890, 1.10, 1e400), so those keep their source text.
const keepNumberSource = (_key: string, value: unknown, context?: { source?: string }) =>
  typeof value === "number" && context?.source !== undefined ? rawJson.rawJSON(context.source) : value;

const isNumberChar = (code: number) =>
  (code >= 0x30 && code <= 0x39) || code === 0x2d || code === 0x2b || code === 0x2e || code === 0x65 || code === 0x45;

// A reviver makes JSON.parse many times slower (about 100 ms for 200,000 values), so it is used only when a number
// outside strings would come back written differently.
const hasNumberChangedByRoundTrip = (text: string) => {
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (inString) {
      if (code === 0x5c) i += 1;
      else if (code === 0x22) inString = false;
    } else if (code === 0x22) {
      inString = true;
    } else if (code === 0x2d || (code >= 0x30 && code <= 0x39)) {
      let end = i + 1;
      while (end < text.length && isNumberChar(text.charCodeAt(end))) end += 1;
      const token = text.slice(i, end);
      if (String(Number(token)) !== token) return true;
      i = end - 1;
    }
  }
  return false;
};

// RE2 reads a string as UTF-8, which has no encoding for half of a surrogate pair: a match after one comes back at the
// wrong place or is missed, leaving part of the value unmasked. So every search runs on a copy with those halves
// replaced. The copy has the same length, so a match's indexes fit the original.
const searchable = (text: string) => (text.isWellFormed() ? text : text.toWellFormed());

const BYTE_ORDER_MARK = String.fromCharCode(0xfeff);
const BLANK_LINE = /^[ \t\r]*$/;
const LEADING_SPACE = /^[ \t\r\n]*/;
const TRAILING_SPACE = /[ \t\r\n]*$/;

const isContainer = (value: unknown) => value !== null && typeof value === "object" && !rawJson.isRawJSON(value);

// The value with the whitespace around it, so serialized output keeps a body's leading and trailing whitespace.
const surroundingSpace = (text: string): [string, string] => [
  LEADING_SPACE.exec(text)?.[0] ?? "",
  TRAILING_SPACE.exec(text)?.[0] ?? ""
];

type TParsedJson = { single: true; value: unknown } | { single: false; lines: { value: unknown; blank: boolean }[] };

// One JSON value, or several with one on each line as in newline-delimited JSON (the CLI's rule): text such as
// "202 555 0123" also parses as several values, and masked one value at a time a pattern can't match across them, so
// several values on one line, or a value spread over lines among others, make it text. Null when it isn't JSON.
const parseJsonDocument = (body: string): TParsedJson | null => {
  const reviver = hasNumberChangedByRoundTrip(body) ? keepNumberSource : undefined;
  try {
    return { single: true, value: JSON.parse(body, reviver) as unknown };
  } catch {
    // Not one value; tried as one value per line below.
  }
  const lines: { value: unknown; blank: boolean }[] = [];
  let values = 0;
  for (const line of body.split("\n")) {
    if (BLANK_LINE.test(line)) {
      lines.push({ value: line, blank: true });
    } else {
      try {
        lines.push({ value: JSON.parse(line, reviver) as unknown, blank: false });
      } catch {
        return null;
      }
      values += 1;
    }
  }
  return values > 1 ? { single: false, lines } : null;
};

const JSON_START = new Set('{["-0123456789tfn'.split("").map((char) => char.charCodeAt(0)));

const firstNonSpace = (text: string, skipByteOrderMark: boolean) => {
  let i = 0;
  for (; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isSpace = code === 0x20 || code === 0x09 || code === 0x0d || code === 0x0a;
    if (!isSpace && !(skipByteOrderMark && code === 0xfeff)) break;
  }
  return i;
};

// Any JSON value can open newline-delimited JSON, so text starting with a number, true, false or null is tried too.
const startsLikeJson = (text: string, index: number) => JSON_START.has(text.charCodeAt(index));

// The end of the value after a ruled key in text: a string, or a single token such as a number or NaN. Text gives no
// safe way to find where an object or an array ends, so one refuses the text. A string cut off before its closing quote
// runs to the end of the text.
const ruledValueEnd = (text: string, start: number) => {
  if (start >= text.length) return start;
  const first = text[start];
  if (first === "{" || first === "[") throw new McpMaskingWithheldError(MCP_MASKING_WITHHELD_REASONS.ruledKeyContainer);
  if (first === '"') {
    for (let i = start + 1; i < text.length; i += 1) {
      if (text[i] === "\\") i += 1;
      else if (text[i] === '"') return i + 1;
    }
    return text.length;
  }
  let end = start;
  while (end < text.length && !",}] \t\r\n".includes(text[end])) end += 1;
  return end;
};

// Whether the text is JSON, newline-delimited JSON included, with an object or an array in it.
const holdsJsonContainer = (text: string): boolean => {
  const parsed = parseJsonDocument(text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text);
  if (!parsed) return false;
  return parsed.single
    ? isContainer(parsed.value)
    : parsed.lines.some((line) => !line.blank && isContainer(line.value));
};

// One reply's masking, ported from the CLI's responseMasker (mask.go). Its counters are what the caps hold the whole
// reply to, so a run is used for one reply only.
const replaceSpans = (text: string, spans: TMaskSpan[]): TMaskedText => {
  if (spans.length === 0) return { text, changed: false };
  spans.sort((a, b) => a[0] - b[0]);
  const parts: string[] = [];
  let last = 0;
  for (let i = 0; i < spans.length;) {
    const start = spans[i][0];
    let end = spans[i][1];
    for (i += 1; i < spans.length && spans[i][0] <= end; i += 1) end = Math.max(end, spans[i][1]);
    parts.push(text.slice(last, start), MCP_MASKED_VALUE);
    last = end;
  }
  parts.push(text.slice(last));
  return { text: parts.join(""), changed: true };
};

export class McpMaskRun {
  private matches = 0;

  private elements = 0;

  private readonly onMatch = () => {
    this.matches += 1;
    if (this.matches > MCP_MASKING_MAX_MATCHES) {
      throw new McpMaskingWithheldError(MCP_MASKING_WITHHELD_REASONS.tooManyMatches);
    }
  };

  constructor(private readonly rules: TCompiledMcpMaskingRules) {}

  // A whole reply body or an SSE event's data, as the CLI's maskDocument masks it. Text that parses as JSON comes back
  // serialized even when nothing in it was masked.
  maskDocument(text: string): TMaskedText {
    this.chargeElements(text);
    return this.maskDocumentAt(text, 0);
  }

  // Text masked as a JSON string value is: opened if it holds JSON, otherwise masked as text.
  maskStringValue(text: string): TMaskedText {
    return this.maskJsonString(text, 0);
  }

  private chargeElements(text: string) {
    const scan = scanJsonElements(text, {
      maxElements: MCP_MASKING_MAX_JSON_ELEMENTS - this.elements,
      maxDepth: MCP_MASKING_MAX_JSON_DEPTH
    });
    if (!scan.ok) {
      throw new McpMaskingWithheldError(
        scan.reason === "too-deep" ? MCP_MASKING_WITHHELD_REASONS.tooDeep : MCP_MASKING_WITHHELD_REASONS.tooManyElements
      );
    }
    this.elements += scan.elements;
  }

  // JSON is masked value by value, so a pattern can't break its syntax. Anything else is masked as text.
  private maskDocumentAt(text: string, nesting: number): TMaskedText {
    if (startsLikeJson(text, firstNonSpace(text, true))) {
      const json = this.maskJson(text, nesting);
      if (json) return json;
    }
    return this.maskAsText(text);
  }

  // Null when the text isn't JSON. JSON held in a string counts only with an object or an array in it, or as a single
  // string. JSON is always written back serialized, even when nothing was masked, so a value JSON.parse dropped for a
  // repeated key never leaves. The scan before parsing has already refused depth past the cap.
  private maskJson(data: string, nesting: number): TMaskedText | null {
    const bom = data.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : "";
    const body = data.slice(bom.length);
    const parsed = parseJsonDocument(body);
    if (!parsed) return null;
    const shape = nesting === 0 ? MCP_BODY_SHAPE : undefined;
    if (parsed.single) {
      if (nesting > 0 && !isContainer(parsed.value) && typeof parsed.value !== "string") return null;
      const [lead, trail] = surroundingSpace(body);
      const masked = this.serializeJson(parsed.value, nesting, shape);
      return { text: bom + lead + masked.text + trail, changed: masked.changed };
    }
    if (nesting > 0 && !parsed.lines.some((line) => !line.blank && isContainer(line.value))) return null;
    const lines = body.split("\n");
    let changed = false;
    const out = parsed.lines.map((line, index) => {
      if (line.blank) return lines[index];
      const [lead, trail] = surroundingSpace(lines[index]);
      const masked = this.serializeJson(line.value, nesting, shape);
      changed = changed || masked.changed;
      return lead + masked.text + trail;
    });
    return { text: bom + out.join("\n"), changed };
  }

  // The CLI's copyJSONValue over a parsed value, walked with a stack rather than recursion and written straight to
  // text, so a key such as __proto__ is only ever a string here.
  private serializeJson(root: unknown, nesting: number, rootShape: TMcpJsonShape | undefined): TMaskedText {
    const out: string[] = [];
    const stack: TFrame[] = [];
    let changed = false;
    let value = root;
    let shape = rootShape;
    let depth = 0;
    for (;;) {
      if (depth > MCP_MASKING_MAX_JSON_DEPTH) throw new McpMaskingWithheldError(MCP_MASKING_WITHHELD_REASONS.tooDeep);
      if (Array.isArray(value)) {
        out.push("[");
        stack.push({ items: value as unknown[], index: 0, shape: shape?.items, depth });
      } else if (isContainer(value)) {
        out.push("{");
        stack.push({ entries: Object.entries(value as Record<string, unknown>), index: 0, shape, depth });
      } else if (typeof value === "string") {
        const masked = this.maskJsonString(value, nesting);
        out.push(JSON.stringify(masked.text));
        changed = changed || masked.changed;
      } else {
        const literal = rawJson.isRawJSON(value) ? value.rawJSON : String(value);
        if (this.matchesAny(literal)) {
          out.push(MCP_MASKED_JSON_VALUE);
          changed = true;
        } else {
          out.push(literal);
        }
      }

      // Closes the containers that end here, until the next value to write.
      let hasNext = false;
      while (!hasNext) {
        const frame = stack[stack.length - 1];
        if (!frame) return { text: out.join(""), changed };
        if (frame.items) {
          if (frame.index >= frame.items.length) {
            out.push("]");
            stack.pop();
          } else {
            if (frame.index > 0) out.push(",");
            value = frame.items[frame.index];
            frame.index += 1;
            shape = frame.shape;
            depth = frame.depth + 1;
            hasNext = true;
          }
        } else if (!frame.entries || frame.index >= frame.entries.length) {
          out.push("}");
          stack.pop();
        } else {
          if (frame.index > 0) out.push(",");
          const [key, member] = frame.entries[frame.index];
          frame.index += 1;
          if (frame.shape?.envelope && JSON_RPC_ENVELOPE_KEYS.has(key)) {
            out.push(JSON.stringify(key), ":");
            const allowed =
              typeof member === "string" || typeof member === "number" || member === null || rawJson.isRawJSON(member);
            if (allowed) {
              out.push(JSON.stringify(member));
            } else if (this.rules.jsonKeys.has(key.toLowerCase())) {
              out.push(MCP_MASKED_JSON_VALUE);
              changed = true;
            } else {
              value = member;
              shape = undefined;
              depth = frame.depth + 1;
              hasNext = true;
            }
          } else if (frame.shape?.kept?.has(key)) {
            out.push(JSON.stringify(key), ":", JSON.stringify(member));
          } else {
            // A key can itself be the value to hide, as in an object keyed by email address.
            const maskedKey = this.maskPatterns(key);
            out.push(JSON.stringify(maskedKey.text), ":");
            changed = changed || maskedKey.changed;
            if (this.rules.jsonKeys.has(key.toLowerCase())) {
              out.push(MCP_MASKED_JSON_VALUE);
              changed = true;
            } else {
              value = member;
              shape = frame.shape?.fields?.get(key);
              depth = frame.depth + 1;
              hasNext = true;
            }
          }
        }
      }
    }
  }

  // A string holding JSON is opened, so keys inside an MCP tool result's text are found too. JSON nested in strings
  // deeper than that is refused rather than masked as text, since a pattern can't apply to JSON still escaped inside a
  // string.
  private maskJsonString(value: string, nesting: number): TMaskedText {
    const opensAsJson =
      startsLikeJson(value, firstNonSpace(value, false)) &&
      (value.includes("{") || value.includes("[") || value.includes('"'));
    if (opensAsJson) {
      this.chargeElements(value);
      if (nesting >= MCP_MASKING_MAX_NESTED_JSON_STRINGS) {
        // Text that opens as an object or an array and doesn't parse, such as several values on one line, is refused
        // too (as the CLI does): whatever it holds is still escaped, and no pattern can be trusted to match it.
        const first = value[firstNonSpace(value, true)];
        if (first === "{" || first === "[" || holdsJsonContainer(value)) {
          throw new McpMaskingWithheldError(MCP_MASKING_WITHHELD_REASONS.nestedStrings);
        }
      } else {
        const json = this.maskJson(value, nesting + 1);
        if (json) return json;
      }
    }
    return this.maskAsText(value);
  }

  private maskAsText(text: string): TMaskedText {
    let current = text;
    let search = searchable(current);
    let hits = this.prefilter(search);
    let keyed = false;
    if (this.rules.ruledKey && hits.includes(this.rules.ruledKeySetIndex)) {
      const ruled = this.maskRuledKeyValues(current, search, this.rules.ruledKey);
      if (ruled.changed) {
        current = ruled.text;
        keyed = true;
        search = searchable(current);
        hits = this.prefilter(search);
      }
    }
    const masked = replaceSpans(current, this.patternSpans(search, hits));
    return { text: masked.text, changed: keyed || masked.changed };
  }

  // A ruled key written as a JSON key in text, as in JSON that doesn't parse or a message quoting a config, has the
  // value after it masked.
  private maskRuledKeyValues(text: string, search: string, ruledKey: McpMaskPattern): TMaskedText {
    const keys = ruledKey.findAll(search, this.onMatch);
    const parts: string[] = [];
    let last = 0;
    for (const [keyStart, valueStart] of keys) {
      // A key inside a value already masked.
      if (keyStart < last) continue;
      const end = ruledValueEnd(text, valueStart);
      if (end === valueStart) continue;
      parts.push(text.slice(last, valueStart), MCP_MASKED_JSON_VALUE);
      last = end;
    }
    if (parts.length === 0) return { text, changed: false };
    parts.push(text.slice(last));
    return { text: parts.join(""), changed: true };
  }

  // Every pattern is matched against the original text and overlapping or touching matches are replaced as one, so an
  // earlier replacement can't split a value a later pattern would have matched. Empty matches are skipped, since
  // replacing one would insert the marker rather than hide anything.
  private maskPatterns(text: string): TMaskedText {
    const search = searchable(text);
    return replaceSpans(text, this.patternSpans(search, this.prefilter(search)));
  }

  // A number, true, false or null, replaced by the marker when a pattern matches it.
  private matchesAny(literal: string): boolean {
    return this.patternSpans(literal, this.prefilter(literal)).length > 0;
  }

  // The non-empty matches of the patterns the prefilter says can match, in the searchable copy of a text.
  private patternSpans(text: string, hits: number[]): TMaskSpan[] {
    const spans: TMaskSpan[] = [];
    let cards = false;
    for (const index of hits) {
      if (index < this.rules.patterns.length) {
        for (const span of this.rules.patterns[index].findAll(text, this.onMatch)) {
          if (span[1] > span[0]) spans.push(span);
        }
      } else if (this.rules.cardNumberSetIndexes.has(index)) {
        cards = true;
      }
    }
    if (cards) {
      for (const span of findCardNumbers(text, this.onMatch)) spans.push(span);
    }
    return spans;
  }

  // Most strings match nothing, and test() is cheaper than match() for those.
  private prefilter(text: string): number[] {
    const { prefilter } = this.rules;
    return prefilter && prefilter.test(text) ? prefilter.match(text) : [];
  }
}
