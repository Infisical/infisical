import RE2 from "re2";
import { describe, expect, it } from "vitest";

import { AgentVaultCredentialType } from "./agent-vault-enums";
import { isMaskingPatternTooComplex } from "./agent-vault-masking-complexity";
import {
  AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS,
  AgentVaultResponseMaskingPreset,
  agentVaultResolvedResponseMaskingSchema,
  agentVaultResponseMaskingSchema,
  agentVaultResponseMaskingUpdateSchema,
  findTooComplexAddedPattern,
  withResolvedResponseMasking
} from "./agent-vault-response-masking-schemas";

type TPatternPreset = keyof typeof AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS;

const maskWith = (preset: TPatternPreset, text: string) =>
  AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS[preset].reduce(
    (masked, pattern) => masked.replace(new RE2(pattern, "g"), "[MASKED]"),
    text
  );

const rules = (masking: Partial<Record<"presets" | "patterns" | "jsonKeys", unknown[]>>) => ({
  presets: [],
  patterns: [],
  jsonKeys: [],
  ...masking
});

describe("agent vault response masking schema", () => {
  it("drops repeated presets", () => {
    expect(
      agentVaultResponseMaskingSchema.parse(
        rules({ presets: [AgentVaultResponseMaskingPreset.Email, AgentVaultResponseMaskingPreset.Email] })
      )
    ).toEqual({ presets: [AgentVaultResponseMaskingPreset.Email], patterns: [], jsonKeys: [] });
  });

  it("takes null to mask nothing", () => {
    expect(agentVaultResponseMaskingSchema.parse(null)).toBeNull();
  });

  it("refuses a rule set that names nothing", () => {
    expect(() => agentVaultResponseMaskingSchema.parse(rules({}))).toThrow("Pick at least one preset");
  });

  it.each(["presets", "patterns", "jsonKeys"])("refuses a rule set that leaves out %s", (part) => {
    const masking: Record<string, unknown> = rules({ presets: [AgentVaultResponseMaskingPreset.Email] });
    delete masking[part];
    expect(() => agentVaultResponseMaskingSchema.parse(masking)).toThrow(`responseMasking.${part} is required`);
  });

  it.each([
    ["", "can't be empty"],
    ["(?=x)", '"(?=x)" isn\'t a valid regular expression.'],
    ["(a)\\1", "isn't a valid regular expression"],
    ["a*", '"a*" also matches empty text. Make it match at least one character'],
    ["x".repeat(257), "longer than 256"],
    ["caf\\u00e9", "uses \\u, which isn't supported. Write \\x{e9} instead."],
    ["\\u{41}", "Write \\x{41} instead."],
    ["\\cA", "uses \\c, which isn't supported. Write \\x{01} instead."],
    ["a\\Cb", "uses \\C, which isn't supported."],
    ["\\p{Script=Latin}", "Write \\p{Latin} instead."],
    ["\\p{Emoji}", "uses \\p{Emoji}, which isn't supported. Use a Unicode category or script"],
    ["SN-\ud83d", "contains invalid text"],
    ["SN\u0000-\\d+", "contains invalid text"],
    [
      "\\pL{2,40}\\s\\pL{2,40}",
      '"\\pL{2,40}\\s\\pL{2,40}" is too complex. Replace counted repeats such as {1,40} with +.'
    ],
    ["(?:\\pL{1,32}){1,8}\\d", "is too complex"],
    ["\\pL{1,200}\\d", "is too complex"]
  ])("refuses the pattern %j", (pattern, message) => {
    const parsed = agentVaultResponseMaskingSchema.safeParse(rules({ patterns: [pattern] }));
    expect(parsed.success ? [] : parsed.error.issues.map((issue) => issue.message)).toEqual([
      expect.stringContaining(message)
    ]);
  });

  it("lets an update send a pattern over the complexity cap, which the service checks against the stored ones", () => {
    const heavy = "\\pL{1,200}\\d";
    expect(agentVaultResponseMaskingSchema.safeParse(rules({ patterns: [heavy] })).success).toBe(false);
    expect(agentVaultResponseMaskingUpdateSchema.safeParse(rules({ patterns: [heavy] })).success).toBe(true);
    // Every other check still runs on an update.
    expect(agentVaultResponseMaskingUpdateSchema.safeParse(rules({ patterns: ["a*"] })).success).toBe(false);
  });

  it("refuses only a pattern over the cap that the service doesn't already have", () => {
    const stored = "\\pL{1,200}\\d";
    const added = "(?:\\pL{1,32}){1,8}\\d";
    expect(findTooComplexAddedPattern([stored, "sk-[a-z0-9]+"], [stored])).toBeNull();
    expect(findTooComplexAddedPattern([stored, added], [stored])).toBe(
      `"${added}" is too complex. Replace counted repeats such as {1,40} with +.`
    );
    expect(findTooComplexAddedPattern([stored], [])).toContain("is too complex");
  });

  it.each([
    "\\pL+\\s\\pL+",
    "[\\s\\S]+?",
    "sk-[A-Za-z0-9]{20,}",
    "\\pL+",
    "\\p{Greek}+",
    "[\\P{Lu}]+",
    "\\p{^Latin}+",
    "\\\\u+",
    "\\x{e9}",
    "(?i)sn-\\d+"
  ])("accepts the pattern %j, which the proxy compiles too", (pattern) => {
    expect(agentVaultResponseMaskingSchema.parse(rules({ patterns: [pattern] }))?.patterns).toEqual([pattern]);
  });

  it("trims patterns, which a stray space would keep from ever matching", () => {
    expect(agentVaultResponseMaskingSchema.parse(rules({ patterns: [" SN-\\d{6} "] }))?.patterns).toEqual([
      "SN-\\d{6}"
    ]);
  });

  it("refuses a JSON key listed twice in different case", () => {
    expect(() => agentVaultResponseMaskingSchema.parse(rules({ jsonKeys: ["serialNumber", "SerialNumber"] }))).toThrow(
      "listed twice"
    );
  });

  it("refuses a JSON key holding half of an emoji", () => {
    expect(() => agentVaultResponseMaskingSchema.parse(rules({ jsonKeys: ["ssn\ud83d"] }))).toThrow(
      "contains invalid text"
    );
  });
});

describe("agent vault response masking complexity cap", () => {
  it.each(Object.entries(AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS))(
    "passes every %s preset pattern",
    (_, patterns) => {
      patterns.forEach((pattern) => expect(isMaskingPatternTooComplex(pattern)).toBe(false));
    }
  );
});

describe("agent vault response masking presets", () => {
  it.each<[TPatternPreset, string, string]>([
    [AgentVaultResponseMaskingPreset.IpAddress, "from 10.0.0.12 ok", "from [MASKED] ok"],
    [AgentVaultResponseMaskingPreset.IpAddress, "gw fe80::1ff:fe23:4567:890a up", "gw [MASKED] up"],
    [AgentVaultResponseMaskingPreset.IpAddress, "gw FE80::1 up", "gw [MASKED] up"],
    [AgentVaultResponseMaskingPreset.IpAddress, "addr 2001:db8:0:0:0:0:2:1", "addr [MASKED]"],
    [AgentVaultResponseMaskingPreset.IpAddress, "addr 2001:db8::, done", "addr [MASKED], done"],
    [AgentVaultResponseMaskingPreset.IpAddress, "loopback ::1 up", "loopback [MASKED] up"],
    [AgentVaultResponseMaskingPreset.IpAddress, "Foo::bar and 10:30:45", "Foo::bar and 10:30:45"],
    [AgentVaultResponseMaskingPreset.IpAddress, "Add::new and db::query", "Add::new and db::query"],
    [AgentVaultResponseMaskingPreset.IpAddress, "version 1.2.3", "version 1.2.3"],
    [AgentVaultResponseMaskingPreset.Email, "mail ana@example.fr now", "mail [MASKED] now"],
    [AgentVaultResponseMaskingPreset.PhoneNumber, "call (202)555-0123 now", "call [MASKED] now"],
    [AgentVaultResponseMaskingPreset.PhoneNumber, "call (202) 555-0123 now", "call [MASKED] now"],
    [AgentVaultResponseMaskingPreset.Jwt, "t=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig end", "t=[MASKED] end"],
    [AgentVaultResponseMaskingPreset.Jwt, "t=eyAiYWxnIjogIkhTMjU2IiB9.eyAic3ViIjogIjEiIH0.sig end", "t=[MASKED] end"],
    [AgentVaultResponseMaskingPreset.Jwt, "t=eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0. end", "t=[MASKED] end"],
    [
      AgentVaultResponseMaskingPreset.Jwt,
      "t=ewogICJhbGciOiAiZGlyIgp9..48V1_ALb6US04U3b.5eym8TW_c8SuK0ltJ3rpYIzOeDQz7TALvtu6UG9oMo4vpzs9tX_EFShS8iB7j6ji.XFBoMYUZodetZdvTiFvSkQ end",
      "t=[MASKED] end"
    ],
    [AgentVaultResponseMaskingPreset.Jwt, "see eyewitness.example.com", "see eyewitness.example.com"],
    [
      AgentVaultResponseMaskingPreset.Jwt,
      "https://eyeglasses-store-assets.s3.amazonaws.com/logo.png",
      "https://eyeglasses-store-assets.s3.amazonaws.com/logo.png"
    ]
  ])("%s masks %j", (preset, text, expected) => {
    expect(maskWith(preset, text)).toBe(expected);
  });

  it("compiles every preset pattern", () => {
    Object.values(AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS)
      .flat()
      .forEach((pattern) => expect(() => new RE2(pattern)).not.toThrow());
  });
});

describe("agent vault resolved response masking", () => {
  const service = {
    id: "s",
    name: "devices",
    allowedMethods: null,
    personalValuesMissing: false,
    credential: { type: AgentVaultCredentialType.Bearer, value: "token" },
    customHeaders: [{ name: "X-Tenant", prefix: "", value: "acme" }],
    substitutions: [{ placeholder: "{{KEY}}", surfaces: ["path"], value: "secret" }]
  };
  const stored = {
    presets: [AgentVaultResponseMaskingPreset.Email, AgentVaultResponseMaskingPreset.CreditCard],
    patterns: ["SN-\\d+"],
    jsonKeys: ["serial"]
  };

  it("sends nothing for a service without rules", () => {
    expect(withResolvedResponseMasking(service, null, false)).toEqual({ ...service, responseMasking: null });
  });

  it("expands presets into patterns for a proxy that masks, and leaves card numbers to the proxy", () => {
    expect(withResolvedResponseMasking(service, stored, true)).toEqual({
      ...service,
      responseMasking: {
        patterns: [...AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS.email, "SN-\\d+"],
        jsonKeys: ["serial"],
        cardNumbers: true
      }
    });
  });

  it("keeps the card number switch through the resolve response's schema", () => {
    const { responseMasking } = withResolvedResponseMasking(
      service,
      { presets: [AgentVaultResponseMaskingPreset.CreditCard], patterns: [], jsonKeys: [] },
      true
    );
    expect(agentVaultResolvedResponseMaskingSchema.nullable().parse(responseMasking)).toEqual({
      patterns: [],
      jsonKeys: [],
      cardNumbers: true
    });
  });

  it.each([
    ["readable", stored],
    ["unreadable", { presets: ["nope"] }]
  ])("allows no method and sends no credential to a proxy that doesn't mask (%s rules)", (_, masking) => {
    expect(withResolvedResponseMasking(service, masking, false)).toEqual({
      ...service,
      allowedMethods: [],
      credential: { type: AgentVaultCredentialType.Passthrough },
      customHeaders: [],
      substitutions: [],
      responseMasking: null
    });
  });

  it("refuses the service when the stored rules can't be read", () => {
    expect(withResolvedResponseMasking(service, { presets: ["nope"] }, true)).toEqual({
      ...service,
      responseMasking: null,
      responseMaskingUnavailable: true
    });
  });
});
