import RE2 from "re2";
import { describe, expect, it } from "vitest";

import {
  AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS,
  AgentVaultResponseMaskingPreset,
  agentVaultResponseMaskingSchema,
  withResolvedResponseMasking
} from "./agent-vault-response-masking-schemas";

const maskWith = (preset: AgentVaultResponseMaskingPreset, text: string) =>
  AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS[preset].reduce(
    (masked, pattern) => masked.replace(new RE2(pattern, "g"), "[MASKED]"),
    text
  );

describe("agent vault response masking schema", () => {
  it("fills in what isn't sent and drops repeated presets", () => {
    expect(
      agentVaultResponseMaskingSchema.parse({
        presets: [AgentVaultResponseMaskingPreset.Email, AgentVaultResponseMaskingPreset.Email]
      })
    ).toEqual({ presets: [AgentVaultResponseMaskingPreset.Email], patterns: [], jsonKeys: [] });
  });

  it("takes null to mask nothing", () => {
    expect(agentVaultResponseMaskingSchema.parse(null)).toBeNull();
  });

  it("refuses a rule set that names nothing", () => {
    expect(() => agentVaultResponseMaskingSchema.parse({})).toThrow("Pick at least one preset");
  });

  it.each([
    ["", "can't be empty"],
    ["(?=x)", "isn't a valid regular expression"],
    ["(a)\\1", "isn't a valid regular expression"],
    ["a*", "matches empty text"],
    ["x".repeat(257), "longer than 256"]
  ])("refuses the pattern %j", (pattern, message) => {
    expect(() => agentVaultResponseMaskingSchema.parse({ patterns: [pattern] })).toThrow(message);
  });

  it("refuses a JSON key listed twice in different case", () => {
    expect(() => agentVaultResponseMaskingSchema.parse({ jsonKeys: ["serialNumber", "SerialNumber"] })).toThrow(
      "listed twice"
    );
  });
});

describe("agent vault response masking presets", () => {
  it.each([
    [AgentVaultResponseMaskingPreset.IpAddress, "from 10.0.0.12 ok", "from [MASKED] ok"],
    [AgentVaultResponseMaskingPreset.IpAddress, "gw fe80::1ff:fe23:4567:890a up", "gw [MASKED] up"],
    [AgentVaultResponseMaskingPreset.IpAddress, "addr 2001:db8:0:0:0:0:2:1", "addr [MASKED]"],
    [AgentVaultResponseMaskingPreset.IpAddress, "Foo::bar and 10:30:45", "Foo::bar and 10:30:45"],
    [AgentVaultResponseMaskingPreset.IpAddress, "version 1.2.3", "version 1.2.3"],
    [AgentVaultResponseMaskingPreset.Email, "mail ana@example.fr now", "mail [MASKED] now"],
    [AgentVaultResponseMaskingPreset.CreditCard, "card 4111 1111 1111 1111.", "card [MASKED]."],
    [AgentVaultResponseMaskingPreset.CreditCard, "amex 3782 822463 10005.", "amex [MASKED]."],
    [AgentVaultResponseMaskingPreset.CreditCard, "jcb 3530111333300000.", "jcb [MASKED]."],
    [AgentVaultResponseMaskingPreset.CreditCard, "unionpay 6200000000000005.", "unionpay [MASKED]."],
    [AgentVaultResponseMaskingPreset.CreditCard, "visa 4000000000000000006.", "visa [MASKED]."],
    [AgentVaultResponseMaskingPreset.CreditCard, "visa 4000 0000 0000 0000 006.", "visa [MASKED]."],
    [AgentVaultResponseMaskingPreset.CreditCard, "diners 3056 9309 0259 04.", "diners [MASKED]."],
    [AgentVaultResponseMaskingPreset.CreditCard, "discover 6445644564456445.", "discover [MASKED]."],
    [AgentVaultResponseMaskingPreset.CreditCard, "order 1234567890123456.", "order 1234567890123456."],
    [AgentVaultResponseMaskingPreset.PhoneNumber, "call (202)555-0123 now", "call [MASKED] now"],
    [AgentVaultResponseMaskingPreset.PhoneNumber, "call (202) 555-0123 now", "call [MASKED] now"],
    [AgentVaultResponseMaskingPreset.Jwt, "t=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig end", "t=[MASKED] end"],
    [AgentVaultResponseMaskingPreset.Jwt, "t=eyAiYWxnIjogIkhTMjU2IiB9.eyAic3ViIjogIjEiIH0.sig end", "t=[MASKED] end"],
    [AgentVaultResponseMaskingPreset.Jwt, "t=ewogICJhbGciOiAiZGlyIgp9..aXY.Y3Q.dGFn end", "t=[MASKED] end"],
    [AgentVaultResponseMaskingPreset.Jwt, "see eyewitness.example.com", "see eyewitness.example.com"]
  ])("%s masks %j", (preset, text, expected) => {
    expect(maskWith(preset, text)).toBe(expected);
  });
});

describe("agent vault resolved response masking", () => {
  const service = { id: "s", name: "devices", allowedMethods: null, personalValuesMissing: false };
  const stored = { presets: [AgentVaultResponseMaskingPreset.Email], patterns: ["SN-\\d+"], jsonKeys: ["serial"] };

  it("sends nothing for a service without rules", () => {
    expect(withResolvedResponseMasking(service, null, false)).toEqual({ ...service, responseMasking: null });
  });

  it("expands presets into patterns for a proxy that masks", () => {
    expect(withResolvedResponseMasking(service, stored, true)).toEqual({
      ...service,
      responseMasking: {
        patterns: [...AGENT_VAULT_RESPONSE_MASKING_PRESET_PATTERNS.email, "SN-\\d+"],
        jsonKeys: ["serial"]
      }
    });
  });

  it.each([
    ["readable", stored],
    ["unreadable", { presets: ["nope"] }]
  ])("allows no method on a proxy that doesn't mask (%s rules)", (_, rules) => {
    expect(withResolvedResponseMasking(service, rules, false)).toEqual({
      ...service,
      allowedMethods: [],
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
