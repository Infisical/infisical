import RE2 from "re2";
import { z } from "zod";

import { AGENT_VAULT } from "@app/lib/api-docs";

import { hasLoneSurrogate } from "./agent-vault-credential-schemas";
import { AgentVaultCredentialType } from "./agent-vault-enums";
import { refineNoDuplicates } from "./agent-vault-list-schema-fns";
import { isMaskingPatternTooComplex } from "./agent-vault-masking-complexity";

export enum AgentVaultResponseMaskingPreset {
  Email = "email",
  IpAddress = "ip-address",
  PhoneNumber = "phone-number",
  CreditCard = "credit-card",
  Jwt = "jwt"
}

// The hex groups of an IPv6 address in one case, since RFC 5952 writes them in lowercase and some systems in uppercase.
// Mixed case is left alone, so a path such as Add::new isn't taken for an address.
const ipv6Patterns = (hex: string) => [
  String.raw`\b(?:${hex}{1,4}:){7}${hex}{1,4}\b`,
  // Compressed, with a group on each side of the "::".
  String.raw`\b${hex}{1,4}(?::${hex}{1,4}){0,6}::${hex}{1,4}(?::${hex}{1,4}){0,6}\b`,
  // Opening with "::", which a word character can't come before, so Foo::bar is left alone.
  String.raw`\B::${hex}{1,4}(?::${hex}{1,4}){0,6}\b`,
  // Ending with "::", which takes two groups before it, so a module path such as db::query is left alone.
  String.raw`\b${hex}{1,4}(?::${hex}{1,4}){1,6}::\B`
];

// Expanded here rather than in the proxy, so a proxy that masks at all masks every preset, including one added after
// its release. Go's regexp and RE2 share a syntax, which is what lets the API check what the proxy will compile. Card
// numbers are the exception: they need a checksum no pattern can express, so the proxy finds them itself
// (`cardNumbers`), and every proxy that masks does.
export const AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS: Record<
  Exclude<AgentVaultResponseMaskingPreset, AgentVaultResponseMaskingPreset.CreditCard>,
  string[]
> = {
  [AgentVaultResponseMaskingPreset.Email]: [String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`],
  [AgentVaultResponseMaskingPreset.IpAddress]: [
    String.raw`\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b`,
    ...ipv6Patterns("[0-9a-f]"),
    ...ipv6Patterns("[0-9A-F]")
  ],
  [AgentVaultResponseMaskingPreset.PhoneNumber]: [
    String.raw`(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)[ .-]?|\b\d{2,4}[ .-])\d{3,4}[ .-]\d{3,4}\b`,
    String.raw`\+\d{10,15}\b`
  ],
  // A JWT's header is JSON, so it encodes to "ey" ({") or "ew" ({ and a line break), whatever its spacing, and the
  // shortest one ({"alg":"none"}) to 19 characters. A JWS's payload is JSON too, which keeps hostnames such as
  // eyeglasses-store-assets.s3.amazonaws.com out. A JWE's second part is random and can be empty, so its five parts
  // are told apart by the lengths of its initialization vector (12 or 16 bytes) and tag (16 bytes or more).
  [AgentVaultResponseMaskingPreset.Jwt]: [
    String.raw`\be[wy][A-Za-z0-9_-]{17,}\.e[wy][A-Za-z0-9_-]*\.[A-Za-z0-9_-]*`,
    String.raw`\be[wy][A-Za-z0-9_-]{17,}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{16,22}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22,}`
  ]
};

export const AGENT_VAULT_MAX_MASKING_PATTERNS = 20;
const AGENT_VAULT_MAX_MASKING_PATTERN_LENGTH = 256;
export const AGENT_VAULT_MAX_MASKING_JSON_KEYS = 50;
const AGENT_VAULT_MAX_MASKING_JSON_KEY_LENGTH = 128;

// The \p{…} names Go's regexp accepts, which the proxy compiles with: Unicode categories and the scripts it knows.
const GO_UNICODE_CLASS_NAMES = new Set(
  (
    "Adlam Ahom Any Arabic Armenian Avestan Balinese Bamum Batak Bengali Bhaiksuki Bopomofo Brahmi Braille Buginese " +
    "Buhid C Carian Cc Cf Chakma Cham Cherokee Chorasmian Cn Co Common Coptic Cs Cuneiform Cypriot Cyrillic Deseret " +
    "Devanagari Dogra Duployan Elbasan Elymaic Ethiopic Georgian Glagolitic Gothic Grantha Greek Gujarati Gurmukhi Han " +
    "Hangul Hanunoo Hatran Hebrew Hiragana Inherited Javanese Kaithi Kannada Katakana Kawi Kharoshthi Khmer Khojki " +
    "Khudawadi L LC Lao Latin Lepcha Limbu Lisu Ll Lm Lo Lt Lu Lycian Lydian M Mahajani Makasar Malayalam Mandaic " +
    "Manichaean Marchen Mc Me Medefaidrin Miao Mn Modi Mongolian Mro Multani Myanmar N Nabataean Nandinagari Nd Newa " +
    "Nko Nl No Nushu Ogham Oriya Osage Osmanya P Palmyrene Pc Pd Pe Pf Phoenician Pi Po Ps Rejang Runic S Samaritan " +
    "Saurashtra Sc Sharada Shavian Siddham Sinhala Sk Sm So Sogdian Soyombo Sundanese Syriac Tagalog Tagbanwa Takri " +
    "Tamil Tangsa Tangut Telugu Thaana Thai Tibetan Tifinagh Tirhuta Toto Ugaritic Vai Vithkuqi Wancho Yezidi Yi Z Zl " +
    "Zp Zs"
  ).split(" ")
);

const hex = (code: number) => code.toString(16);

// node-re2 rewrites some JavaScript syntax before RE2 sees it, so a pattern can compile here and not in the proxy:
// \u escapes, \c control escapes, \C, and \p names Go doesn't know. Each is refused with what to write instead.
const goIncompatibleSyntax = (pattern: string): string | null => {
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] === "\\") {
      const next = pattern[i + 1];
      const rest = pattern.slice(i);
      if (next === "u") {
        const code = /^\\u\{([0-9a-fA-F]+)\}|^\\u([0-9a-fA-F]{4})/.exec(rest);
        const digits = code ? (code[1] ?? code[2]).replace(/^0+(?=.)/, "") : "…";
        return `"${pattern}" uses \\u, which isn't supported. Write \\x{${digits}} instead.`;
      }
      if (next === "c") {
        const letter = /^\\c([A-Za-z])/.exec(rest);
        const code = letter ? hex(letter[1].toUpperCase().charCodeAt(0) - 64).padStart(2, "0") : "…";
        return `"${pattern}" uses \\c, which isn't supported. Write \\x{${code}} instead.`;
      }
      if (next === "C") {
        return `"${pattern}" uses \\C, which isn't supported. Use . to match any character.`;
      }
      if (next === "p" || next === "P") {
        const braced = /^\\[pP]\{\^?([^}]*)\}/.exec(rest);
        const name = braced ? braced[1] : (pattern[i + 2] ?? "");
        if (!GO_UNICODE_CLASS_NAMES.has(name)) {
          const script = /^(?:Script|sc|Script_Extensions|scx)=(.+)$/.exec(name);
          return script && GO_UNICODE_CLASS_NAMES.has(script[1])
            ? `"${pattern}" uses \\${next}{${name}}, which isn't supported. Write \\${next}{${script[1]}} instead.`
            : `"${pattern}" uses \\${next}{${name}}, which isn't supported. Use a Unicode category or script, such as \\p{L} or \\p{Latin}.`;
        }
      }
      i += 1;
    }
  }
  return null;
};

const tooComplexMessage = (pattern: string) =>
  `"${pattern}" is too complex. Replace counted repeats such as {1,40} with +.`;

// `capComplexity` is off only for an update's schema, which can't tell a pattern being added from one the service
// already has: the service checks the added ones there (findTooComplexAddedPattern).
const patternError = (pattern: string, { capComplexity }: { capComplexity: boolean }) => {
  if (!pattern) return "A pattern can't be empty.";
  if (pattern.length > AGENT_VAULT_MAX_MASKING_PATTERN_LENGTH)
    return `"${pattern.slice(0, 40)}…" is longer than ${AGENT_VAULT_MAX_MASKING_PATTERN_LENGTH} characters.`;
  // Postgres refuses such text in jsonb, which would otherwise fail the save with a 500.
  if (hasLoneSurrogate(pattern) || pattern.includes("\0"))
    return "A pattern contains invalid text, such as half of an emoji. Type it again.";
  let compiled: RE2;
  try {
    compiled = new RE2(pattern);
  } catch {
    return `"${pattern}" isn't a valid regular expression.`;
  }
  const incompatible = goIncompatibleSyntax(pattern);
  if (incompatible) return incompatible;
  if (capComplexity && isMaskingPatternTooComplex(pattern)) return tooComplexMessage(pattern);
  // Almost always a slip for +. The proxy skips empty matches, so the + form masks the same text.
  if (compiled.test(""))
    return `"${pattern}" also matches empty text. Make it match at least one character, such as with + instead of *.`;
  return null;
};

// Trimmed like every other list in a service, since a stray space would never match and can't be seen afterwards. A
// space a pattern means to match can be written [ ].
const patternSchema = (options: { capComplexity: boolean }) =>
  z
    .string()
    .trim()
    .superRefine((pattern, ctx) => {
      const message = patternError(pattern, options);
      if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    });

const jsonKeySchema = z
  .string()
  .trim()
  .min(1, "A JSON key can't be empty.")
  .max(
    AGENT_VAULT_MAX_MASKING_JSON_KEY_LENGTH,
    `A JSON key can be at most ${AGENT_VAULT_MAX_MASKING_JSON_KEY_LENGTH} characters.`
  )
  .refine(
    (key) => !hasLoneSurrogate(key) && !key.includes("\0"),
    "A JSON key contains invalid text, such as half of an emoji. Type it again."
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

// A PATCH replaces the whole rule set, so each part is required: one left out would otherwise be cleared, and what it
// masked would reach agents with nothing to say so.
const requiredPart = (part: string) => ({
  required_error: `responseMasking.${part} is required, since an update replaces every masking rule. Send [] for none.`
});

// NULL masks nothing. `.nullable()` without `.optional()`, so a PATCH omitting the field leaves the column alone and
// an explicit null clears it. A rule set that names nothing is refused rather than stored, so a stored rule set
// always masks something.
const responseMaskingSchema = (options: { capComplexity: boolean }) =>
  z
    .object({
      presets: z
        .array(z.nativeEnum(AgentVaultResponseMaskingPreset), requiredPart("presets"))
        .max(Object.keys(AgentVaultResponseMaskingPreset).length)
        .transform((presets) => [...new Set(presets)])
        .describe(AGENT_VAULT.SERVICE.responseMaskingPresets),
      patterns: z
        .array(patternSchema(options), requiredPart("patterns"))
        .max(
          AGENT_VAULT_MAX_MASKING_PATTERNS,
          `A service can mask at most ${AGENT_VAULT_MAX_MASKING_PATTERNS} custom patterns.`
        )
        .superRefine(refineNoDuplicates)
        .describe(AGENT_VAULT.SERVICE.responseMaskingPatterns),
      jsonKeys: z
        .array(jsonKeySchema, requiredPart("jsonKeys"))
        .max(
          AGENT_VAULT_MAX_MASKING_JSON_KEYS,
          `A service can mask at most ${AGENT_VAULT_MAX_MASKING_JSON_KEYS} JSON keys.`
        )
        .superRefine(refineNoCaseDuplicates)
        .describe(AGENT_VAULT.SERVICE.responseMaskingJsonKeys)
    })
    .refine(
      (masking) => masking.presets.length + masking.patterns.length + masking.jsonKeys.length > 0,
      "Pick at least one preset, pattern or JSON key, or send null to mask nothing."
    )
    .nullable();

export const agentVaultResponseMaskingSchema = responseMaskingSchema({ capComplexity: true });

// A service's stored patterns come back with every save, and one saved before the complexity cap must not block the
// rest of the edit, so an update is checked against the stored patterns instead.
export const agentVaultResponseMaskingUpdateSchema = responseMaskingSchema({ capComplexity: false });

// The message for the first pattern an update adds that is over the cap, or null. A pattern the service already has is
// let through: the managed MCP gateway refuses to mask with it anyway, and refusing the save would block every edit.
export const findTooComplexAddedPattern = (sent: string[], stored: string[]) => {
  const kept = new Set(stored);
  const added = sent.find((pattern) => !kept.has(pattern) && isMaskingPatternTooComplex(pattern));
  return added === undefined ? null : tooComplexMessage(added);
};

export type TAgentVaultResponseMasking = {
  presets: AgentVaultResponseMaskingPreset[];
  patterns: string[];
  jsonKeys: string[];
};

// What the proxy is sent: presets expanded into patterns, except card numbers, which it finds itself. The resolve
// response serializes through this schema, which drops any field it doesn't list, so the type comes from it.
export const agentVaultResolvedResponseMaskingSchema = z.object({
  patterns: z.string().array(),
  jsonKeys: z.string().array(),
  cardNumbers: z.boolean()
});
export type TAgentVaultResolvedResponseMasking = z.infer<typeof agentVaultResolvedResponseMaskingSchema>;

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
    ...masking.presets.flatMap((preset) =>
      preset === AgentVaultResponseMaskingPreset.CreditCard ? [] : AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS[preset]
    ),
    ...masking.patterns
  ],
  jsonKeys: masking.jsonKeys,
  cardNumbers: masking.presets.includes(AgentVaultResponseMaskingPreset.CreditCard)
});

type TResolvableService = {
  allowedMethods: string[] | null;
  credential: unknown;
  customHeaders: unknown[];
  substitutions: unknown[];
};

/**
 * Masking fails closed. A proxy that doesn't announce masking gets the service with no allowed methods, which every
 * released proxy since v0.43.133 refuses every request on (personalValuesMissing only reached v0.44.9, and its refusal
 * tells the agent to set up a credential). v0.43.132 has no allowedMethods and would broker the request anyway, so the
 * service also carries no credential, custom headers or substitutions: that proxy forwards it with nothing injected.
 */
export const withResolvedResponseMasking = <T extends TResolvableService>(
  service: T,
  stored: unknown,
  supportsResponseMasking: boolean
): T & { responseMasking: TAgentVaultResolvedResponseMasking | null; responseMaskingUnavailable?: true } => {
  const masking = parseStoredResponseMasking(stored);
  if (masking === null) return { ...service, responseMasking: null };
  if (!supportsResponseMasking) {
    return {
      ...service,
      allowedMethods: [],
      credential: { type: AgentVaultCredentialType.Passthrough },
      customHeaders: [],
      substitutions: [],
      responseMasking: null
    };
  }
  if (masking === "invalid") return { ...service, responseMasking: null, responseMaskingUnavailable: true };
  return { ...service, responseMasking: toResolvedResponseMasking(masking) };
};

// What a proxy sends in resolve's `capabilities` when it masks responses. A contract with the CLI.
export const AGENT_VAULT_PROXY_CAPABILITY_RESPONSE_MASKING = "response-masking";
