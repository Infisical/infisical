import { describe, expect, test } from "vitest";

import { PamDevicePostureCheck, PamDevicePostureProvider } from "./pam-device-posture-enums";
import {
  compareVersions,
  evaluateDevicePosture,
  evaluateSentinelOneChecks,
  toSentinelOneDeviceFacts
} from "./pam-device-posture-fns";
import {
  PamDeviceInfoSchema,
  PamDevicePosturePolicySchema,
  TPamSentinelOnePostureProvider
} from "./pam-device-posture-schemas";

const CONNECTION_ID = "6c3f6a8e-1b1a-4a55-9a8a-0b4f2a2f3c11";

const agent = (overrides: Record<string, unknown> = {}) => ({
  modelName: "MacBookPro18,3",
  osType: "macos",
  osName: "macOS",
  osRevision: "15.4.1 (24E263)",
  isActive: true,
  infected: false,
  activeThreats: 0,
  operationalState: "na",
  encryptedApplications: true,
  lastActiveDate: "2026-11-27T11:30:00Z",
  ...overrides
});

const config = (checks: Partial<TPamSentinelOnePostureProvider["checks"]> = {}): TPamSentinelOnePostureProvider => ({
  provider: PamDevicePostureProvider.SentinelOne,
  connectionId: CONNECTION_ID,
  checks: {
    [PamDevicePostureCheck.DiskEncrypted]: true,
    [PamDevicePostureCheck.MinimumOsVersion]: { macos: "15.0", windows: "10.0.22631" },
    ...checks
  }
});

const facts = (overrides?: Record<string, unknown>) =>
  toSentinelOneDeviceFacts({ serial: "C02X", agent: agent(overrides) as never });

describe("evaluateSentinelOneChecks", () => {
  test("passes a protected, compliant device", () => {
    const results = evaluateSentinelOneChecks(config(), facts());
    expect(results.map((r) => [r.check, r.passed])).toEqual([
      [PamDevicePostureCheck.ProtectedDevice, true],
      [PamDevicePostureCheck.DiskEncrypted, true],
      [PamDevicePostureCheck.MinimumOsVersion, true]
    ]);
  });

  test("stops at the protected device check when the serial has no agent", () => {
    const results = evaluateSentinelOneChecks(config(), toSentinelOneDeviceFacts({ serial: "C02X", agent: null }));
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ check: PamDevicePostureCheck.ProtectedDevice, passed: false });
  });

  test.each([
    ["the agent is inactive", { isActive: false }],
    ["the device is infected", { infected: true }],
    ["infection isn't reported", { infected: null }],
    ["a threat is active", { activeThreats: 2 }],
    ["threats aren't reported", { activeThreats: null }],
    ["protection is disabled", { operationalState: "fully_disabled" }],
    ["protection state isn't reported", { operationalState: null }]
  ])("fails the protected device check when %s", (_, overrides) => {
    const results = evaluateSentinelOneChecks(config(), facts(overrides));
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ check: PamDevicePostureCheck.ProtectedDevice, passed: false });
  });

  test("fails each optional check on its own fact", () => {
    const results = evaluateSentinelOneChecks(config(), facts({ encryptedApplications: false, osRevision: "14.6.1" }));
    expect(results.filter((r) => !r.passed).map((r) => r.check)).toEqual([
      PamDevicePostureCheck.DiskEncrypted,
      PamDevicePostureCheck.MinimumOsVersion
    ]);
  });

  test("skips checks that are off", () => {
    const results = evaluateSentinelOneChecks(
      config({
        [PamDevicePostureCheck.DiskEncrypted]: false,
        [PamDevicePostureCheck.MinimumOsVersion]: null
      }),
      facts({ encryptedApplications: false })
    );
    expect(results.map((r) => [r.check, r.passed])).toEqual([[PamDevicePostureCheck.ProtectedDevice, true]]);
  });

  test("reads a Windows build number as a 10.0 version", () => {
    const pass = evaluateSentinelOneChecks(
      config(),
      facts({ osType: "windows", osName: "Windows 11 Pro", osRevision: "22631" })
    );
    expect(pass.find((r) => r.check === PamDevicePostureCheck.MinimumOsVersion)).toMatchObject({ passed: true });
    const fail = evaluateSentinelOneChecks(config(), facts({ osType: "windows", osRevision: "19045" }));
    expect(fail.find((r) => r.check === PamDevicePostureCheck.MinimumOsVersion)).toMatchObject({ passed: false });
  });

  test("fails the minimum version when SentinelOne reports no OS version", () => {
    const results = evaluateSentinelOneChecks(config(), facts({ osRevision: null }));
    expect(results.find((r) => r.check === PamDevicePostureCheck.MinimumOsVersion)).toMatchObject({ passed: false });
  });

  test("skips a minimum version not set for the device's platform", () => {
    const results = evaluateSentinelOneChecks(
      config({ [PamDevicePostureCheck.MinimumOsVersion]: { windows: "10.0.22631" } }),
      facts()
    );
    expect(results.some((r) => r.check === PamDevicePostureCheck.MinimumOsVersion)).toBe(false);
  });
});

describe("evaluateDevicePosture", () => {
  const policy = { providers: [config()] };

  test("reports the provider's error and fails closed", () => {
    const result = evaluateDevicePosture(policy, { [CONNECTION_ID]: { error: "Couldn't reach SentinelOne" } });
    expect(result).toMatchObject({ passed: false, error: "Couldn't reach SentinelOne" });
  });

  test("fails closed when the connection wasn't looked up", () => {
    expect(evaluateDevicePosture(policy, {}).passed).toBe(false);
  });

  test("passes when every check passes", () => {
    expect(evaluateDevicePosture(policy, { [CONNECTION_ID]: { facts: facts() } }).passed).toBe(true);
  });
});

describe("PamDevicePosturePolicySchema", () => {
  test("only accepts Windows minimums in 10.0.build form", () => {
    const withWindows = (windows: string) =>
      PamDevicePosturePolicySchema.safeParse({
        providers: [{ ...config(), checks: { [PamDevicePostureCheck.MinimumOsVersion]: { windows } } }]
      }).success;
    expect(withWindows("11")).toBe(false);
    expect(withWindows("22631")).toBe(false);
    expect(withWindows("10.0.22631")).toBe(true);
  });

  test("rejects an empty provider list and malformed versions", () => {
    expect(PamDevicePosturePolicySchema.safeParse({ providers: [] }).success).toBe(false);
    expect(
      PamDevicePosturePolicySchema.safeParse({
        providers: [{ ...config(), checks: { [PamDevicePostureCheck.MinimumOsVersion]: { macos: "15.x" } } }]
      }).success
    ).toBe(false);
  });
});

test("compareVersions compares numerically", () => {
  expect(compareVersions("15.10", "15.9")).toBeGreaterThan(0);
  expect(compareVersions("10.0.22631", "10.0.22631.0")).toBe(0);
  expect(compareVersions("14.6.1", "15.0")).toBeLessThan(0);
});

describe("device identity inputs", () => {
  test("keeps the SentinelOne agent ID in the facts", () => {
    expect(facts({ uuid: "63709730-6D64-5007-A0F5-D02543316350" }).agentId).toBe(
      "63709730-6D64-5007-A0F5-D02543316350"
    );
  });

  test("rejects control characters in device fields", () => {
    expect(PamDeviceInfoSchema.safeParse({ serialNumber: "AB\u0000CD", platform: "macos" }).success).toBe(false);
    expect(PamDeviceInfoSchema.safeParse({ serialNumber: "AB\nCD", platform: "macos" }).success).toBe(false);
    expect(
      PamDeviceInfoSchema.safeParse({ serialNumber: "C02X", platform: "macos", agentId: "63709730" }).success
    ).toBe(true);
  });
});
