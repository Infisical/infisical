import RE2 from "re2";

// Relative, and only files that import re2 or each other: the masking child loads this file without the app.
import { isMaskingPatternTooComplex } from "../../agent-vault/agent-vault-masking-complexity";
import { MCP_CARD_NUMBER_PATTERNS } from "./mcp-mask-card-numbers";
import { McpMaskPattern } from "./mcp-mask-pattern";
import { McpMaskRun, TCompiledMcpMaskingRules, TMaskedText } from "./mcp-mask-run";
import {
  MCP_MASKING_COMBINED_MAX_MEM,
  MCP_MASKING_MAX_OUTPUT_BYTES,
  MCP_MASKING_WITHHELD_REASONS
} from "./mcp-masking-constants";
import { McpMaskingUnavailableError } from "./mcp-masking-errors";
import { McpMaskingWithheldError } from "./mcp-masking-withheld-error";

// Presets already expanded, as resolve sends them.
export type TMcpMaskingRules = { patterns: string[]; jsonKeys: string[]; cardNumbers: boolean };

export type TMcpMaskOutcome =
  | { masked: false; body: string }
  | { masked: true; body: string }
  | { withheld: true; reason: string };

// Always send `body`, never the original: JSON comes back serialized even when nothing in it was masked (`masked`
// false), so nothing can hide behind a repeated key.
export type TMcpMasker = {
  // A whole JSON-RPC reply body, one message or a batch. Never throws: anything it can't mask is withheld.
  maskJsonBody(body: string): TMcpMaskOutcome;
  // One SSE event's data, its lines already joined. Same rules.
  maskSseEventData(data: string): TMcpMaskOutcome;
  // Text that isn't a JSON body, such as a tool description or an error message, masked as a JSON string value is.
  maskText(text: string): TMcpMaskOutcome;
};

// Go's regexp.QuoteMeta.
const quoteMeta = (text: string) => text.replace(/[\\.+*?()|[\]{}^$]/g, "\\$&");

const compileRules = (rules: TMcpMaskingRules): TCompiledMcpMaskingRules => {
  const sources: string[] = [];
  const patterns = rules.patterns.map((pattern) => {
    let compiled: McpMaskPattern;
    try {
      compiled = new McpMaskPattern(pattern);
    } catch {
      throw new McpMaskingUnavailableError(`The masking pattern "${pattern}" doesn't compile.`);
    }
    // Patterns saved before the complexity cap existed are checked here too.
    if (isMaskingPatternTooComplex(pattern)) {
      throw new McpMaskingUnavailableError(`The masking pattern "${pattern}" is too complex to apply.`);
    }
    sources.push(pattern);
    return compiled;
  });

  const cardNumberSetIndexes = new Set<number>();
  if (rules.cardNumbers) {
    MCP_CARD_NUMBER_PATTERNS.forEach((pattern) => {
      cardNumberSetIndexes.add(sources.length);
      sources.push(pattern);
    });
  }

  let ruledKey: McpMaskPattern | null = null;
  let ruledKeySetIndex = -1;
  if (rules.jsonKeys.length > 0) {
    const source = String.raw`(?i)"(?:${rules.jsonKeys.map(quoteMeta).join("|")})"\s*:\s*`;
    ruledKey = new McpMaskPattern(source);
    ruledKeySetIndex = sources.length;
    sources.push(source);
  }

  return {
    patterns,
    prefilter: sources.length > 0 ? new RE2.Set(sources, "u", { maxMem: MCP_MASKING_COMBINED_MAX_MEM }) : null,
    cardNumberSetIndexes,
    ruledKey,
    ruledKeySetIndex,
    jsonKeys: new Set(rules.jsonKeys.map((key) => key.toLowerCase()))
  };
};

const toOutcome = (original: string, mask: () => TMaskedText): TMcpMaskOutcome => {
  try {
    const result = mask();
    if (result.text !== original && Buffer.byteLength(result.text, "utf8") > MCP_MASKING_MAX_OUTPUT_BYTES) {
      return { withheld: true, reason: MCP_MASKING_WITHHELD_REASONS.tooLarge };
    }
    return result.changed ? { masked: true, body: result.text } : { masked: false, body: result.text };
  } catch (error) {
    if (error instanceof McpMaskingWithheldError) return { withheld: true, reason: error.reason };
    return { withheld: true, reason: MCP_MASKING_WITHHELD_REASONS.failed };
  }
};

// Throws McpMaskingUnavailableError when a rule can't be applied under the caps, so the service is refused (the CLI's
// toResponseMasker) rather than passing through what that rule was meant to hide.
export const compileMcpMasker = (rules: TMcpMaskingRules): TMcpMasker => {
  let compiled: TCompiledMcpMaskingRules;
  try {
    compiled = compileRules(rules);
  } catch (error) {
    if (error instanceof McpMaskingUnavailableError) throw error;
    throw new McpMaskingUnavailableError("The service's masking rules can't be compiled within the memory cap.");
  }
  return {
    maskJsonBody: (body) => toOutcome(body, () => new McpMaskRun(compiled).maskDocument(body)),
    maskSseEventData: (data) => toOutcome(data, () => new McpMaskRun(compiled).maskDocument(data)),
    maskText: (text) => toOutcome(text, () => new McpMaskRun(compiled).maskStringValue(text))
  };
};
