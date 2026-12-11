import RE2 from "re2";
import { z } from "zod";

import { refineNoDuplicates } from "./agent-vault-list-schema-fns";

export enum AgentVaultResponseMaskingPreset {
  Email = "email",
  IpAddress = "ip-address",
  PhoneNumber = "phone-number",
  CreditCard = "credit-card",
  Jwt = "jwt"
}

// Expanded here rather than in the proxy, so a proxy that masks at all masks every preset, including one added after
// its release. Go's regexp and RE2 share a syntax, which is what lets the API check what the proxy will compile.
export const AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS: Record<AgentVaultResponseMaskingPreset, string[]> = {
  [AgentVaultResponseMaskingPreset.Email]: [String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`],
  [AgentVaultResponseMaskingPreset.IpAddress]: [
    String.raw`\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b`,
    String.raw`(?i)\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b`,
    // Compressed forms need a group on at least one side of the "::", so a lone "::" (as in Foo::bar) is left alone.
    String.raw`(?i)\b[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}\b)?|::[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}\b`
  ],
  [AgentVaultResponseMaskingPreset.PhoneNumber]: [
    String.raw`(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)[ .-]?|\b\d{2,4}[ .-])\d{3,4}[ .-]\d{3,4}\b`,
    String.raw`\+\d{10,15}\b`
  ],
  // Visa, Mastercard, American Express, Diners Club, JCB, Discover and UnionPay, 13 to 19 digits in groups of four.
  [AgentVaultResponseMaskingPreset.CreditCard]: [
    String.raw`\b(?:4\d{3}|5[1-5]\d{2}|2[2-7]\d{2}|3(?:0[0-5]\d|[4-9]\d{2})|6(?:011|2\d{2}|4[4-9]\d|5\d{2}))(?:[ -]?\d{4}){2}[ -]?\d{1,4}(?:[ -]?\d{1,3})?\b`,
    // American Express groups its 15 digits 4-6-5.
    String.raw`\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b`
  ],
  // A JWT's header is JSON, so it encodes to "ey" ({") or "ew" ({ and a line break), whatever its spacing, and the
  // shortest one ({"alg":"none"}) to 19 characters, which keeps names like eyewitness.example.com out. The rest isn't
  // matched by content, since a JWE's second part is random and can be empty. A JWE has five parts, a JWS three.
  [AgentVaultResponseMaskingPreset.Jwt]: [
    String.raw`\be[wy][A-Za-z0-9_-]{17,}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+){0,2}`
  ]
};

export const AGENT_VAULT_MAX_MASKING_PATTERNS = 20;
const AGENT_VAULT_MAX_MASKING_PATTERN_LENGTH = 256;
export const AGENT_VAULT_MAX_MASKING_JSON_KEYS = 50;
const AGENT_VAULT_MAX_MASKING_JSON_KEY_LENGTH = 128;

const patternError = (pattern: string) => {
  if (!pattern) return "A pattern can't be empty.";
  if (pattern.length > AGENT_VAULT_MAX_MASKING_PATTERN_LENGTH)
    return `"${pattern.slice(0, 40)}…" is longer than ${AGENT_VAULT_MAX_MASKING_PATTERN_LENGTH} characters.`;
  let compiled: RE2;
  try {
    compiled = new RE2(pattern);
  } catch {
    return `"${pattern}" isn't a valid regular expression. Lookarounds and backreferences aren't supported.`;
  }
  // A pattern that matches nothing at all would mask between every character.
  if (compiled.test("")) return `"${pattern}" matches empty text, so it would mask nothing useful.`;
  return null;
};

// Not trimmed: a leading space can be part of what the author means to match.
const patternSchema = z.string().superRefine((pattern, ctx) => {
  const message = patternError(pattern);
  if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
});

const jsonKeySchema = z
  .string()
  .trim()
  .min(1, "A JSON key can't be empty.")
  .max(
    AGENT_VAULT_MAX_MASKING_JSON_KEY_LENGTH,
    `A JSON key can be at most ${AGENT_VAULT_MAX_MASKING_JSON_KEY_LENGTH} characters.`
  );

// The proxy matches JSON keys case-insensitively, so two keys that differ only by case are the same rule.
const refineNoCaseDuplicates = (keys: string[], ctx: z.RefinementCtx) => {
  const seen = new Set<string>();
  keys.forEach((key, index) => {
    const folded = key.toLowerCase();
    if (seen.has(folded)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `The JSON key "${key}" is listed twice.`, path: [index] });
    }
    seen.add(folded);
  });
};

// NULL masks nothing. `.nullable()` without `.optional()`, so a PATCH omitting the field leaves the column alone and
// an explicit null clears it. A rule set that names nothing is refused rather than stored, so a stored rule set
// always masks something.
export const agentVaultResponseMaskingSchema = z
  .object({
    presets: z
      .array(z.nativeEnum(AgentVaultResponseMaskingPreset))
      .max(Object.keys(AgentVaultResponseMaskingPreset).length)
      .transform((presets) => [...new Set(presets)])
      .default([]),
    patterns: z
      .array(patternSchema)
      .max(
        AGENT_VAULT_MAX_MASKING_PATTERNS,
        `A service can mask at most ${AGENT_VAULT_MAX_MASKING_PATTERNS} custom patterns.`
      )
      .superRefine(refineNoDuplicates)
      .default([]),
    jsonKeys: z
      .array(jsonKeySchema)
      .max(
        AGENT_VAULT_MAX_MASKING_JSON_KEYS,
        `A service can mask at most ${AGENT_VAULT_MAX_MASKING_JSON_KEYS} JSON keys.`
      )
      .superRefine(refineNoCaseDuplicates)
      .default([])
  })
  .refine(
    (masking) => masking.presets.length + masking.patterns.length + masking.jsonKeys.length > 0,
    "Pick at least one preset, pattern or JSON key, or send null to mask nothing."
  )
  .nullable();

export type TAgentVaultResponseMasking = {
  presets: AgentVaultResponseMaskingPreset[];
  patterns: string[];
  jsonKeys: string[];
};

// What the proxy is sent: presets expanded, so it only ever compiles patterns.
export type TAgentVaultResolvedResponseMasking = { patterns: string[]; jsonKeys: string[] };

const StoredResponseMaskingSchema = z.object({
  presets: z.array(z.nativeEnum(AgentVaultResponseMaskingPreset)).default([]),
  patterns: z.array(z.string()).default([]),
  jsonKeys: z.array(z.string()).default([])
});

// The column is jsonb, so a row is read through the schema rather than cast. A row that doesn't parse can't be
// shown or applied safely, and resolve refuses the service rather than skip its masking.
export const parseStoredResponseMasking = (value: unknown): TAgentVaultResponseMasking | null | "invalid" => {
  if (value === null || value === undefined) return null;
  const parsed = StoredResponseMaskingSchema.safeParse(value);
  return parsed.success ? parsed.data : "invalid";
};

export const toResolvedResponseMasking = (masking: TAgentVaultResponseMasking): TAgentVaultResolvedResponseMasking => ({
  patterns: [
    ...masking.presets.flatMap((preset) => AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS[preset]),
    ...masking.patterns
  ],
  jsonKeys: masking.jsonKeys
});

/**
 * Masking fails closed. A proxy that doesn't announce masking gets the service with no allowed methods, which every
 * released proxy since v0.44.0 refuses every request on (personalValuesMissing only reached v0.44.9, and its refusal
 * tells the agent to set up a credential).
 */
export const withResolvedResponseMasking = <T extends { allowedMethods: string[] | null }>(
  service: T,
  stored: unknown,
  supportsResponseMasking: boolean
): T & { responseMasking: TAgentVaultResolvedResponseMasking | null; responseMaskingUnavailable?: true } => {
  const masking = parseStoredResponseMasking(stored);
  if (masking === null) return { ...service, responseMasking: null };
  if (!supportsResponseMasking) {
    return { ...service, allowedMethods: [], responseMasking: null };
  }
  if (masking === "invalid") return { ...service, responseMasking: null, responseMaskingUnavailable: true };
  return { ...service, responseMasking: toResolvedResponseMasking(masking) };
};

// What a proxy sends in resolve's `capabilities` when it masks responses. A contract with the CLI.
export const AGENT_VAULT_PROXY_CAPABILITY_RESPONSE_MASKING = "response-masking";
