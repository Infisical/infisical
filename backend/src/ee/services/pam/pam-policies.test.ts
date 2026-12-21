import RE2 from "re2";
import { describe, expect, test } from "vitest";

import { accountTypeSupportsSessionLogMasking, PamAccountType } from "./pam-enums";
import {
  assertGatewayEnforcesResultPolicies,
  buildPamPolicyRules,
  defaultTemplatePolicies,
  getApplicablePolicies,
  PAM_OUTPUT_MASKING_PRESET_PATTERNS,
  PamColumnMaskingMode,
  PamOutputMaskingPreset,
  PamPolicyType,
  PamSettingType,
  resolveAccessControls,
  resolveMaxRowsReturned,
  resolveOutputMasking,
  resultPolicyGatewayOptions,
  validatePolicyValues
} from "./pam-policies";

describe("getApplicablePolicies", () => {
  test("returns the universal policies for any account type", () => {
    const keys = getApplicablePolicies(PamAccountType.Postgres).map((p) => p.key);
    expect(keys).toContain(PamPolicyType.RequireMfa);
    expect(keys).toContain(PamPolicyType.AllowBreakGlass);
    expect(keys).toContain(PamPolicyType.RequireReason);
    expect(keys).toContain(PamPolicyType.MaxSessionDuration);
  });

  test("returns command blocking only for SSH", () => {
    const sshKeys = getApplicablePolicies(PamAccountType.SSH).map((p) => p.key);
    expect(sshKeys).toContain(PamPolicyType.CommandBlocking);

    const pgKeys = getApplicablePolicies(PamAccountType.Postgres).map((p) => p.key);
    expect(pgKeys).not.toContain(PamPolicyType.CommandBlocking);

    const mysqlKeys = getApplicablePolicies(PamAccountType.MySQL).map((p) => p.key);
    expect(mysqlKeys).not.toContain(PamPolicyType.CommandBlocking);
  });
});

describe("validatePolicyValues", () => {
  test("returns empty data for null/undefined", () => {
    expect(validatePolicyValues(PamAccountType.SSH, null)).toEqual({ ok: true, data: {} });
    expect(validatePolicyValues(PamAccountType.SSH, undefined)).toEqual({ ok: true, data: {} });
  });

  test("accepts valid policy values", () => {
    expect(
      validatePolicyValues(PamAccountType.SSH, {
        [PamPolicyType.RequireMfa]: true,
        [PamPolicyType.MaxSessionDuration]: 3600
      })
    ).toEqual({
      ok: true,
      data: { [PamPolicyType.RequireMfa]: true, [PamPolicyType.MaxSessionDuration]: 3600 }
    });
  });

  test("rejects an unknown policy", () => {
    expect(validatePolicyValues(PamAccountType.SSH, { "not-a-policy": true }).ok).toBe(false);
  });

  test("rejects an invalid value shape", () => {
    expect(validatePolicyValues(PamAccountType.SSH, { [PamPolicyType.RequireMfa]: "nope" }).ok).toBe(false);
    expect(validatePolicyValues(PamAccountType.SSH, { [PamPolicyType.MaxSessionDuration]: 10 }).ok).toBe(false);
  });

  test("accepts valid command blocking patterns for SSH", () => {
    const result = validatePolicyValues(PamAccountType.SSH, {
      [PamPolicyType.CommandBlocking]: "rm -rf.*\nsudo su\nshutdown"
    });
    expect(result.ok).toBe(true);
  });

  test("rejects command blocking for non-SSH types", () => {
    const result = validatePolicyValues(PamAccountType.Postgres, {
      [PamPolicyType.CommandBlocking]: "rm -rf.*"
    });
    expect(result.ok).toBe(false);
  });

  test("rejects non-string command blocking values", () => {
    expect(validatePolicyValues(PamAccountType.SSH, { [PamPolicyType.CommandBlocking]: ["rm"] }).ok).toBe(false);
    expect(validatePolicyValues(PamAccountType.SSH, { [PamPolicyType.CommandBlocking]: true }).ok).toBe(false);
  });

  test("rejects command blocking with too many patterns", () => {
    const tooMany = Array.from({ length: 21 }, (_, i) => `pattern${i}`).join("\n");
    expect(validatePolicyValues(PamAccountType.SSH, { [PamPolicyType.CommandBlocking]: tooMany }).ok).toBe(false);
  });

  test("rejects command blocking with a pattern exceeding 500 chars", () => {
    const longPattern = "a".repeat(501);
    expect(validatePolicyValues(PamAccountType.SSH, { [PamPolicyType.CommandBlocking]: longPattern }).ok).toBe(false);
  });

  test("rejects invalid regex patterns", () => {
    expect(validatePolicyValues(PamAccountType.SSH, { [PamPolicyType.CommandBlocking]: "[unclosed" }).ok).toBe(false);
    expect(validatePolicyValues(PamAccountType.SSH, { [PamPolicyType.CommandBlocking]: "(unmatched" }).ok).toBe(false);
  });
});

describe("resolveAccessControls", () => {
  const DEFAULTS = {
    requiresApproval: false,
    allowAutoApproval: false,
    allowBreakGlass: false,
    requireReason: false,
    requireMfa: false,
    maxSessionDurationSeconds: null,
    maxAccessDurationSeconds: null,
    devicePosture: null
  };

  test("falls back to defaults for a missing or non-object map", () => {
    expect(resolveAccessControls(null)).toEqual(DEFAULTS);
    expect(resolveAccessControls(undefined)).toEqual(DEFAULTS);
    expect(resolveAccessControls("not-an-object")).toEqual(DEFAULTS);
    expect(resolveAccessControls(42)).toEqual(DEFAULTS);
  });

  test("falls back to defaults for an empty map", () => {
    expect(resolveAccessControls({})).toEqual(DEFAULTS);
  });

  test("resolves a fully populated map", () => {
    expect(
      resolveAccessControls({
        [PamPolicyType.RequireReason]: true,
        [PamPolicyType.RequireMfa]: true,
        [PamPolicyType.MaxSessionDuration]: 3600
      })
    ).toEqual({ ...DEFAULTS, requireReason: true, requireMfa: true, maxSessionDurationSeconds: 3600 });
  });

  test("resolves each policy independently of the others", () => {
    expect(resolveAccessControls({ [PamPolicyType.RequireMfa]: true })).toEqual({
      ...DEFAULTS,
      requireMfa: true
    });
    expect(resolveAccessControls({ [PamPolicyType.MaxSessionDuration]: 60 })).toEqual({
      ...DEFAULTS,
      maxSessionDurationSeconds: 60
    });
  });

  test("break-glass only resolves alongside the approval it exists to skip", () => {
    expect(
      resolveAccessControls({
        [PamPolicyType.RequiresApproval]: true,
        [PamPolicyType.AllowBreakGlass]: true
      }).allowBreakGlass
    ).toBe(true);
    expect(resolveAccessControls({ [PamPolicyType.AllowBreakGlass]: true }).allowBreakGlass).toBe(false);
    expect(
      resolveAccessControls({
        [PamPolicyType.RequiresApproval]: true,
        [PamPolicyType.AllowBreakGlass]: "true"
      }).allowBreakGlass
    ).toBe(false);
  });

  test("auto-approval only resolves alongside the approval it decides", () => {
    expect(
      resolveAccessControls({
        [PamPolicyType.RequiresApproval]: true,
        [PamPolicyType.AllowAutoApproval]: true
      }).allowAutoApproval
    ).toBe(true);
    expect(resolveAccessControls({ [PamPolicyType.AllowAutoApproval]: true }).allowAutoApproval).toBe(false);
  });

  test("treats the boolean gates as strict: only literal true enables them", () => {
    expect(resolveAccessControls({ [PamPolicyType.RequireMfa]: false }).requireMfa).toBe(false);
    // a non-boolean stored value fails its schema and resolves to the default, never throws
    expect(resolveAccessControls({ [PamPolicyType.RequireMfa]: "true" }).requireMfa).toBe(false);
    expect(resolveAccessControls({ [PamPolicyType.RequireReason]: 1 }).requireReason).toBe(false);
  });

  test("drops a stored duration that fails its schema rather than passing it through", () => {
    // out of range (schema is 60..86400)
    expect(resolveAccessControls({ [PamPolicyType.MaxSessionDuration]: 10 }).maxSessionDurationSeconds).toBeNull();
    expect(resolveAccessControls({ [PamPolicyType.MaxSessionDuration]: 999999 }).maxSessionDurationSeconds).toBeNull();
    // wrong type
    expect(resolveAccessControls({ [PamPolicyType.MaxSessionDuration]: "3600" }).maxSessionDurationSeconds).toBeNull();
    // non-integer
    expect(resolveAccessControls({ [PamPolicyType.MaxSessionDuration]: 60.5 }).maxSessionDurationSeconds).toBeNull();
  });

  test("max access duration only resolves alongside the approval it limits", () => {
    expect(
      resolveAccessControls({
        [PamPolicyType.RequiresApproval]: true,
        [PamPolicyType.MaxAccessDuration]: 3600
      }).maxAccessDurationSeconds
    ).toBe(3600);
    expect(resolveAccessControls({ [PamPolicyType.MaxAccessDuration]: 3600 }).maxAccessDurationSeconds).toBeNull();
  });

  test("drops a stored max access duration outside 60 seconds to 7 days", () => {
    const resolve = (value: unknown) =>
      resolveAccessControls({ [PamPolicyType.RequiresApproval]: true, [PamPolicyType.MaxAccessDuration]: value })
        .maxAccessDurationSeconds;
    expect(resolve(59)).toBeNull();
    expect(resolve(604_801)).toBeNull();
    expect(resolve(604_800)).toBe(604_800);
    expect(resolve("3600")).toBeNull();
  });

  test("ignores unknown keys in the stored map", () => {
    expect(resolveAccessControls({ "not-a-policy": true, [PamPolicyType.RequireMfa]: true })).toEqual({
      ...DEFAULTS,
      requireMfa: true
    });
  });
});

describe("buildPamPolicyRules", () => {
  const empty = { commandBlockingPatterns: [], maskingPatterns: [], maskingBuiltInDetection: false };

  test("returns null when nothing is configured", () => {
    expect(buildPamPolicyRules(empty)).toBeNull();
  });

  test("emits command blocking on its own", () => {
    expect(buildPamPolicyRules({ ...empty, commandBlockingPatterns: ["rm\\s+-rf"] })).toEqual({
      [PamPolicyType.CommandBlocking]: { patterns: ["rm\\s+-rf"] }
    });
  });

  // Must serialize exactly as it did before built-in detection existed.
  test("emits custom masking patterns with detection off", () => {
    expect(buildPamPolicyRules({ ...empty, maskingPatterns: ["password=\\S+"] })).toEqual({
      [PamSettingType.SessionLogMasking]: { patterns: ["password=\\S+"], builtInDetection: false }
    });
  });

  // The case the old shape could not express.
  test("emits the masking rule for detection alone", () => {
    expect(buildPamPolicyRules({ ...empty, maskingBuiltInDetection: true })).toEqual({
      [PamSettingType.SessionLogMasking]: { patterns: [], builtInDetection: true }
    });
  });

  test("emits both arms together", () => {
    expect(
      buildPamPolicyRules({
        commandBlockingPatterns: ["shutdown"],
        maskingPatterns: ["token=\\S+"],
        maskingBuiltInDetection: true
      })
    ).toEqual({
      [PamPolicyType.CommandBlocking]: { patterns: ["shutdown"] },
      [PamSettingType.SessionLogMasking]: { patterns: ["token=\\S+"], builtInDetection: true }
    });
  });
});

describe("accountTypeSupportsSessionLogMasking", () => {
  // RDP recordings are base64 frames.
  const unmaskable = [PamAccountType.Windows, PamAccountType.WindowsAd];

  test("is false for types with no maskable session log", () => {
    expect(unmaskable.every((type) => !accountTypeSupportsSessionLogMasking(type))).toBe(true);
  });

  test("is true for everything else", () => {
    const rest = Object.values(PamAccountType).filter((type) => !unmaskable.includes(type));
    expect(rest.every(accountTypeSupportsSessionLogMasking)).toBe(true);
  });
});

describe("output masking presets", () => {
  const masks = (preset: keyof typeof PAM_OUTPUT_MASKING_PRESET_PATTERNS, value: string) =>
    new RE2(PAM_OUTPUT_MASKING_PRESET_PATTERNS[preset]).test(value);

  test.each<[keyof typeof PAM_OUTPUT_MASKING_PRESET_PATTERNS, string]>([
    [PamOutputMaskingPreset.Email, "jane.doe+billing@corp.example.co.uk"],
    [PamOutputMaskingPreset.PhoneNumber, "(555) 123-4567"],
    [PamOutputMaskingPreset.PhoneNumber, "+44 20 7946 0958"],
    [PamOutputMaskingPreset.PhoneNumber, "+14155552671"],
    [PamOutputMaskingPreset.Ssn, "123-45-6789"],
    [PamOutputMaskingPreset.IpAddress, "10.20.30.40"],
    [PamOutputMaskingPreset.Jwt, "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln"],
    [PamOutputMaskingPreset.ConnectionString, "postgres://app:hunter2@db:5432/app"],
    [PamOutputMaskingPreset.ConnectionString, "redis://:hunter2@cache:6379"]
  ])("%s masks %s", (preset, value) => {
    expect(masks(preset, value)).toBe(true);
  });

  // A broader pattern would also hit these, blanking ordinary query output.
  test.each(["2026-11-10", "1731300000000", "ORD-2026-000123", "10.0.1", "12:30:45", "https://example.com:8443/a"])(
    "no preset masks %s",
    (value) => {
      expect(
        (Object.keys(PAM_OUTPUT_MASKING_PRESET_PATTERNS) as (keyof typeof PAM_OUTPUT_MASKING_PRESET_PATTERNS)[]).some(
          (preset) => masks(preset, value)
        )
      ).toBe(false);
    }
  );

  test("connection string matches stay inside one URL's credentials", () => {
    const matches = (value: string) =>
      new RE2(PAM_OUTPUT_MASKING_PRESET_PATTERNS[PamOutputMaskingPreset.ConnectionString], "g").match(value);
    expect(matches(`{"url":"https://example.com:8443/a","email":"jane@corp.com"}`)).toBeNull();
    expect(matches(`{"a":"https://u:p1@h1/x","b":"https://u:p2@h2/y"}`)).toEqual(["https://u:p1@", "https://u:p2@"]);
    expect(matches("postgres://app:p@ss@db:5432/app")).toEqual(["postgres://app:p@ss@"]);
    expect(matches("postgres://app:it's-secret@db/app")).toEqual(["postgres://app:it's-secret@"]);
  });

  test("dedupes presets and caps the list at the number of presets", () => {
    expect(
      validatePolicyValues(PamAccountType.SSH, { [PamPolicyType.OutputMasking]: { presets: ["email", "email"] } })
    ).toEqual({ ok: true, data: { [PamPolicyType.OutputMasking]: { presets: ["email"], patterns: "" } } });
    expect(
      validatePolicyValues(PamAccountType.SSH, { [PamPolicyType.OutputMasking]: { presets: Array(9).fill("email") } })
        .ok
    ).toBe(false);
  });
});

describe("resultPolicyGatewayOptions", () => {
  test("only lets a masked account's session use a gateway that enforces masking", () => {
    const { filter } = resultPolicyGatewayOptions({
      accountType: PamAccountType.Postgres,
      templatePolicies: { [PamPolicyType.OutputMasking]: { presets: [PamOutputMaskingPreset.Email], patterns: "" } }
    });
    expect(filter?.({ capabilities: { outputMasking: true } })).toBe(true);
    expect(filter?.({ capabilities: {} })).toBe(false);
    expect(resultPolicyGatewayOptions({ accountType: PamAccountType.Postgres, templatePolicies: {} })).toEqual({});
  });

  test("requires column masking support for column rules and for Snowflake or MongoDB masking", () => {
    const columns = resultPolicyGatewayOptions({
      accountType: PamAccountType.Postgres,
      templatePolicies: {
        [PamPolicyType.OutputMasking]: {
          columns: { mode: PamColumnMaskingMode.MaskListed, rules: ["public.users.ssn"] }
        }
      }
    });
    expect(columns.filter?.({ capabilities: { outputMasking: true } })).toBe(false);
    expect(columns.filter?.({ capabilities: { outputMasking: true, columnMasking: true } })).toBe(true);

    const mongo = resultPolicyGatewayOptions({
      accountType: PamAccountType.MongoDB,
      templatePolicies: { [PamPolicyType.OutputMasking]: { presets: [PamOutputMaskingPreset.Email] } }
    });
    expect(mongo.filter?.({ capabilities: { outputMasking: true } })).toBe(false);
    expect(mongo.filter?.({ capabilities: { columnMasking: true } })).toBe(true);
  });

  test("requires row limit support for Max Rows Returned", () => {
    const { filter, unavailableMessage } = resultPolicyGatewayOptions({
      accountType: PamAccountType.Snowflake,
      templatePolicies: { [PamPolicyType.MaxRowsReturned]: 500 }
    });
    expect(filter?.({ capabilities: { columnMasking: true } })).toBe(false);
    expect(filter?.({ capabilities: { maxRowsReturned: true } })).toBe(true);
    expect(unavailableMessage).toContain("row limit");
  });
});

describe("column masking validation", () => {
  const masking = (accountType: PamAccountType, columns: unknown) =>
    validatePolicyValues(accountType, { [PamPolicyType.OutputMasking]: { columns } });

  test("accepts rules shaped for each database", () => {
    expect(masking(PamAccountType.Postgres, { mode: "deny", rules: ["public.users.ssn", "*.*.password_*"] }).ok).toBe(
      true
    );
    expect(masking(PamAccountType.Snowflake, { mode: "allow", rules: ["ANALYTICS.PUBLIC.USERS.ID"] }).ok).toBe(true);
    expect(masking(PamAccountType.MongoDB, { mode: "deny", rules: ["crm.customers.address.street"] }).ok).toBe(true);
  });

  test("rejects rules with the wrong number of segments, naming the rule", () => {
    const result = masking(PamAccountType.Postgres, { mode: "deny", rules: ["users.ssn"] });
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.message).toContain("'users.ssn'");
    expect(masking(PamAccountType.Snowflake, { mode: "deny", rules: ["public.users.ssn"] }).ok).toBe(false);
    expect(masking(PamAccountType.Postgres, { mode: "deny", rules: ["public..ssn"] }).ok).toBe(false);
  });

  test("rejects column rules on SSH", () => {
    expect(masking(PamAccountType.SSH, { mode: "deny", rules: ["a.b.c"] }).ok).toBe(false);
  });

  test("rejects quoted names, which would never match, and shows the rule without quotes", () => {
    const result = masking(PamAccountType.Postgres, { mode: "deny", rules: ['public.customers."Tax ID"'] });
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.message).toContain("'public.customers.Tax ID'");
    expect(masking(PamAccountType.Postgres, { mode: "deny", rules: ["public.customers.Tax ID"] }).ok).toBe(true);
  });

  test("rejects unknown keys, so a misspelled rules isn't saved as no rules", () => {
    const result = masking(PamAccountType.Postgres, { mode: "deny", rule: ["public.users.ssn"] });
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.message).toContain("'rule'");
  });
});

describe("resolveOutputMasking columns", () => {
  test("still reads a stored policy with a key or a rule that saving would refuse", () => {
    expect(
      resolveOutputMasking(
        {
          [PamPolicyType.OutputMasking]: {
            columns: { mode: PamColumnMaskingMode.MaskListed, rules: ['public.users."SSN"'], addedLater: true }
          }
        },
        PamAccountType.Postgres
      )?.columns
    ).toEqual({ mode: PamColumnMaskingMode.MaskListed, rules: ['public.users."SSN"'] });
  });

  test("sends show-only with no rules, since it masks every column", () => {
    expect(
      resolveOutputMasking(
        { [PamPolicyType.OutputMasking]: { columns: { mode: PamColumnMaskingMode.ShowOnlyListed, rules: [] } } },
        PamAccountType.Postgres
      )
    ).toEqual({
      patterns: [],
      accountCredentials: false,
      creditCards: false,
      columns: { mode: PamColumnMaskingMode.ShowOnlyListed, rules: [] }
    });
  });

  test("drops mask-listed with no rules, and column rules for account types without them", () => {
    expect(
      resolveOutputMasking(
        { [PamPolicyType.OutputMasking]: { columns: { mode: PamColumnMaskingMode.MaskListed, rules: [] } } },
        PamAccountType.Postgres
      )
    ).toBeNull();
    expect(
      resolveOutputMasking(
        { [PamPolicyType.OutputMasking]: { columns: { mode: PamColumnMaskingMode.MaskListed, rules: ["a.b.c"] } } },
        PamAccountType.SSH
      )
    ).toBeNull();
  });
});

describe("defaultTemplatePolicies", () => {
  test("keeps Output Masking on by default only where older gateways already enforce it", () => {
    expect(defaultTemplatePolicies(PamAccountType.Postgres)).toBeDefined();
    expect(defaultTemplatePolicies(PamAccountType.SSH)).toBeDefined();
    expect(defaultTemplatePolicies(PamAccountType.Snowflake)).toBeUndefined();
    expect(defaultTemplatePolicies(PamAccountType.MongoDB)).toBeUndefined();
  });
});

describe("Max Rows Returned", () => {
  test("applies to the databases the gateway can limit", () => {
    for (const accountType of [PamAccountType.Postgres, PamAccountType.Snowflake, PamAccountType.MongoDB]) {
      expect(getApplicablePolicies(accountType).map((p) => p.key)).toContain(PamPolicyType.MaxRowsReturned);
    }
    expect(getApplicablePolicies(PamAccountType.MySQL).map((p) => p.key)).not.toContain(PamPolicyType.MaxRowsReturned);
  });

  test("validates the range and reaches the gateway rules", () => {
    expect(validatePolicyValues(PamAccountType.Postgres, { [PamPolicyType.MaxRowsReturned]: 0 }).ok).toBe(false);
    expect(validatePolicyValues(PamAccountType.Postgres, { [PamPolicyType.MaxRowsReturned]: 1000 }).ok).toBe(true);
    expect(resolveMaxRowsReturned({ [PamPolicyType.MaxRowsReturned]: 1000 })).toBe(1000);
    expect(
      buildPamPolicyRules({
        commandBlockingPatterns: [],
        maxRowsReturned: 1000,
        maskingPatterns: [],
        maskingBuiltInDetection: false
      })
    ).toEqual({ [PamPolicyType.MaxRowsReturned]: { maxRows: 1000 } });
  });
});

describe("resolveOutputMasking", () => {
  test("sends the card preset as a flag, since the gateway checks the Luhn checksum", () => {
    expect(
      resolveOutputMasking({
        [PamPolicyType.OutputMasking]: { presets: [PamOutputMaskingPreset.CreditCard], patterns: "" }
      })
    ).toEqual({ patterns: [], accountCredentials: false, creditCards: true });
  });

  test("sends the account credentials preset as a flag for the gateway, not a pattern", () => {
    expect(
      resolveOutputMasking({
        [PamPolicyType.OutputMasking]: { presets: [PamOutputMaskingPreset.AccountCredentials], patterns: "" }
      })
    ).toEqual({ patterns: [], accountCredentials: true, creditCards: false });
  });
});

describe("assertGatewayEnforcesResultPolicies", () => {
  const masked = {
    accountType: PamAccountType.Postgres,
    templatePolicies: { [PamPolicyType.OutputMasking]: { presets: [PamOutputMaskingPreset.Email], patterns: "" } }
  };
  const gatewayReadService = (capabilities: Record<string, boolean> | null) => ({
    findGatewayById: async () => ({ name: "edge", capabilities }) as never
  });

  test("says the gateway never connected when it has no heartbeat", async () => {
    await expect(assertGatewayEnforcesResultPolicies(gatewayReadService(null), "gw", masked)).rejects.toThrow(
      "Gateway 'edge' has never connected to Infisical. Start the gateway and try again."
    );
  });

  test("refuses a gateway that can't enforce the account's policies", async () => {
    await expect(assertGatewayEnforcesResultPolicies(gatewayReadService({}), "gw", masked)).rejects.toThrow(
      "Gateway 'edge' must be updated to the latest version before it can enforce this account's output masking"
    );
  });

  test("accepts a gateway that can, and any gateway for an account without them", async () => {
    await expect(
      assertGatewayEnforcesResultPolicies(gatewayReadService({ outputMasking: true }), "gw", masked)
    ).resolves.toBeUndefined();
    await expect(
      assertGatewayEnforcesResultPolicies(gatewayReadService({}), "gw", {
        accountType: PamAccountType.Postgres,
        templatePolicies: {}
      })
    ).resolves.toBeUndefined();
  });
});
