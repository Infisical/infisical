import { AgentVaultResponseMaskingPreset } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultResponseMasking } from "@app/hooks/api/agentVault/types";

export const RESPONSE_MASKING_PRESETS = Object.values(AgentVaultResponseMaskingPreset);

export const RESPONSE_MASKING_PRESET_LABELS: Record<AgentVaultResponseMaskingPreset, string> = {
  [AgentVaultResponseMaskingPreset.Email]: "Email addresses",
  [AgentVaultResponseMaskingPreset.IpAddress]: "IP addresses",
  [AgentVaultResponseMaskingPreset.PhoneNumber]: "US-style phone numbers",
  [AgentVaultResponseMaskingPreset.CreditCard]: "Card numbers",
  [AgentVaultResponseMaskingPreset.Jwt]: "JSON Web Tokens"
};

export const MAX_MASKING_PATTERNS = 20;
export const MAX_MASKING_PATTERN_LENGTH = 256;
export const MAX_MASKING_JSON_KEYS = 50;
export const MAX_MASKING_JSON_KEY_LENGTH = 128;

// The proxy runs patterns with Go's regexp (RE2), which has no lookaround or backreferences. JavaScript accepts both,
// so they are refused here by name; anything else RE2 rejects the API refuses on save.
const UNSUPPORTED_PATTERN_SYNTAX_RE = /\(\?<?[=!]|\\[1-9]|\\k</;

// RE2's flag groups, (?i) and (?i:…), which JavaScript doesn't accept. They change what matches, not whether the
// pattern matches empty text, so they are dropped for the checks made here.
const RE2_FLAG_GROUP_RE = /\(\?[imsU-]+\)/g;
const RE2_SCOPED_FLAG_GROUP_RE = /\(\?[imsU-]+:/g;

export const maskingPatternError = (pattern: string, existing: string[]): string | null => {
  if (pattern.length > MAX_MASKING_PATTERN_LENGTH) {
    return `Use at most ${MAX_MASKING_PATTERN_LENGTH} characters.`;
  }
  if (existing.includes(pattern)) return "This pattern is already in the list.";
  if (existing.length >= MAX_MASKING_PATTERNS) {
    return `You can add at most ${MAX_MASKING_PATTERNS} patterns.`;
  }
  if (UNSUPPORTED_PATTERN_SYNTAX_RE.test(pattern)) {
    return "Lookarounds and backreferences aren't supported.";
  }
  let compiled: RegExp;
  try {
    compiled = new RegExp(
      pattern.replace(RE2_FLAG_GROUP_RE, "").replace(RE2_SCOPED_FLAG_GROUP_RE, "(?:")
    );
  } catch {
    // RE2 also accepts syntax JavaScript doesn't, such as \A, \z and \pL, so the API makes the final call on save.
    return null;
  }
  if (compiled.test(""))
    return "This pattern also matches empty text. Make it match at least one character, such as with + instead of *.";
  return null;
};

export const maskingJsonKeyError = (key: string, existing: string[]): string | null => {
  if (key.length > MAX_MASKING_JSON_KEY_LENGTH) {
    return `Use at most ${MAX_MASKING_JSON_KEY_LENGTH} characters.`;
  }
  const lower = key.toLowerCase();
  if (existing.some((candidate) => candidate.toLowerCase() === lower)) {
    return "This key is already in the list. Keys match in any case.";
  }
  if (existing.length >= MAX_MASKING_JSON_KEYS) {
    return `You can add at most ${MAX_MASKING_JSON_KEYS} JSON keys.`;
  }
  return null;
};

export type TResponseMaskingDraft = {
  presets: AgentVaultResponseMaskingPreset[];
  patterns: string[];
  jsonKeys: string[];
};

export const BLANK_RESPONSE_MASKING: TResponseMaskingDraft = {
  presets: [],
  patterns: [],
  jsonKeys: []
};

export const responseMaskingDraftOf = (
  masking?: TAgentVaultResponseMasking | null
): TResponseMaskingDraft =>
  masking
    ? {
        presets: [...masking.presets],
        patterns: [...masking.patterns],
        jsonKeys: [...masking.jsonKeys]
      }
    : BLANK_RESPONSE_MASKING;

// An empty rule set is sent as null, which the API stores as masking nothing.
export const buildResponseMasking = (
  draft: TResponseMaskingDraft
): TAgentVaultResponseMasking | null =>
  draft.presets.length || draft.patterns.length || draft.jsonKeys.length
    ? {
        presets: RESPONSE_MASKING_PRESETS.filter((preset) => draft.presets.includes(preset)),
        patterns: draft.patterns,
        jsonKeys: draft.jsonKeys
      }
    : null;

export const responseMaskingSummary = (masking?: TAgentVaultResponseMasking | null) => {
  if (!masking) return [];
  return [
    ...masking.presets.map((preset) => RESPONSE_MASKING_PRESET_LABELS[preset]),
    ...(masking.patterns.length
      ? [`${masking.patterns.length} pattern${masking.patterns.length === 1 ? "" : "s"}`]
      : []),
    ...(masking.jsonKeys.length
      ? [`${masking.jsonKeys.length} JSON key${masking.jsonKeys.length === 1 ? "" : "s"}`]
      : [])
  ];
};
