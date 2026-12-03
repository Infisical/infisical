import { describe, expect, test } from "vitest";

import { ActorType } from "@app/lib/auth/actor-types";
import { ForbiddenRequestError } from "@app/lib/errors";

import { PamAccessType } from "../pam/pam-enums";
import {
  PamDevicePostureCheck,
  PamDevicePostureErrorCode,
  PamDeviceVerificationStatus
} from "./pam-device-posture-enums";
import {
  enforceDevicePosture,
  getBoundGrants,
  getDeviceVerificationMismatch,
  getUnboundGrant,
  PamDeviceVerificationMismatch
} from "./pam-device-posture-service";

const bound = (serial: string, minutes = 60) => ({
  attributes: { deviceSerialNumber: serial },
  expiresAt: new Date(Date.now() + minutes * 60_000)
});
const unbound = () => ({ attributes: {}, expiresAt: new Date(Date.now() + 60 * 60_000) });

describe("getBoundGrants", () => {
  test("binds when every active grant names a device", () => {
    expect(getBoundGrants([bound("A"), bound("B")])).toHaveLength(2);
  });

  test("doesn't bind when any active grant allows any device", () => {
    expect(getBoundGrants([bound("A"), unbound()])).toBeNull();
  });

  test("ignores expired grants", () => {
    expect(getBoundGrants([bound("A", -1)])).toBeNull();
    expect(getBoundGrants([bound("A"), { ...unbound(), expiresAt: new Date(Date.now() - 1000) }])).toHaveLength(1);
  });

  test("doesn't bind without grants", () => {
    expect(getBoundGrants([])).toBeNull();
  });
});

describe("getUnboundGrant", () => {
  test("picks the longest lasting grant that allows any device", () => {
    const short = { attributes: {}, expiresAt: new Date(Date.now() + 60_000) };
    const long = { attributes: {}, expiresAt: new Date(Date.now() + 120_000) };
    expect(getUnboundGrant([bound("A", 600), short, long])).toBe(long);
  });

  test("returns null when every grant is bound", () => {
    expect(getUnboundGrant([bound("A")])).toBeNull();
  });

  test("agrees with getBoundGrants at the same instant, even as a grant expires", () => {
    const now = new Date();
    const expiring = { attributes: {}, expiresAt: new Date(now.getTime() + 1) };
    const grants = [bound("A"), expiring];
    expect(getBoundGrants(grants, now)).toBeNull();
    expect(getUnboundGrant(grants, now)).toBe(expiring);
  });
});

describe("enforceDevicePosture", () => {
  const CONNECTION_ID = "6c3f6a8e-1b1a-4a55-9a8a-0b4f2a2f3c11";
  const policy = {
    providers: [
      {
        provider: "sentinelone",
        connectionId: CONNECTION_ID,
        checks: {
          [PamDevicePostureCheck.DiskEncrypted]: true,
          [PamDevicePostureCheck.MinimumOsVersion]: null
        }
      }
    ]
  };
  const account = { id: "acc-1", templatePolicies: { "device-posture": policy } };
  const facts = (encrypted: boolean) => ({
    [CONNECTION_ID]: {
      facts: {
        found: true,
        serial: "S1",
        model: null,
        platform: "macos",
        osName: "macOS",
        osVersion: "15.4",
        active: true,
        infected: false,
        activeThreats: 0,
        operationalState: "na",
        encrypted
      }
    }
  });
  const row = (overrides: Record<string, unknown> = {}) => ({
    id: "ver-1",
    userId: "user-1",
    accountId: "acc-1",
    accessType: PamAccessType.Session,
    status: PamDeviceVerificationStatus.Passed,
    completedAt: new Date(),
    deviceSerialNumber: "S1",
    facts: facts(true),
    checks: [],
    ...overrides
  });
  const run = (verification: ReturnType<typeof row> | null, extra: Record<string, unknown> = {}) =>
    enforceDevicePosture(
      { pamDeviceVerificationDAL: { findById: async () => verification as never } },
      {
        account,
        deviceVerificationId: verification ? "ver-1" : undefined,
        actorType: ActorType.USER,
        actorId: "user-1",
        ...extra
      }
    );
  const errorCode = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return null;
    } catch (error) {
      expect(error).toBeInstanceOf(ForbiddenRequestError);
      return (error as ForbiddenRequestError).name;
    }
  };

  test("does nothing for an account without a device policy or bound grant", async () => {
    const result = await enforceDevicePosture(
      { pamDeviceVerificationDAL: { findById: async () => undefined as never } },
      { account: { id: "acc-1", templatePolicies: {} }, actorType: ActorType.USER, actorId: "user-1" }
    );
    expect(result).toBeNull();
  });

  test("accepts a fresh passed check", async () => {
    expect(await run(row())).toMatchObject({ id: "ver-1" });
  });

  test("refuses machine identities", async () => {
    await expect(run(row(), { actorType: ActorType.IDENTITY })).rejects.toThrow("machine identities");
  });

  test.each([
    ["no check", null],
    ["another user's check", row({ userId: "user-2" })],
    ["a check for another account", row({ accountId: "acc-2" })],
    ["a check for another action", row({ accessType: PamAccessType.Credential })],
    ["an expired check", row({ completedAt: new Date(Date.now() - 6 * 60_000) })],
    ["a check that no longer covers the current policy", row({ facts: facts(false) })]
  ])("asks for a new check for %s", async (_, verification) => {
    expect(await errorCode(run(verification))).toBe(PamDevicePostureErrorCode.VerificationRequired);
  });

  test("refuses a failed check", async () => {
    expect(await errorCode(run(row({ status: PamDeviceVerificationStatus.Failed })))).toBe(
      PamDevicePostureErrorCode.PostureFailed
    );
  });

  test("refuses a passed check from another device than the bound grant's", async () => {
    expect(await errorCode(run(row(), { boundSerialNumbers: ["OTHER"] }))).toBe(
      PamDevicePostureErrorCode.PostureFailed
    );
    expect(await run(row(), { boundSerialNumbers: ["S1"] })).toMatchObject({ id: "ver-1" });
  });
});

describe("getDeviceVerificationMismatch", () => {
  const target = { userId: "u1", accountId: "a1", accessType: PamAccessType.Session };
  const check = (overrides: Record<string, unknown> = {}) =>
    ({ userId: "u1", accountId: "a1", accessType: "session", completedAt: new Date(), ...overrides }) as never;

  test("accepts a fresh check for the same user, account and action", () => {
    expect(getDeviceVerificationMismatch(check(), target)).toBeNull();
  });

  test("names why a check can't be used", () => {
    expect(getDeviceVerificationMismatch(null, target)).toBe(PamDeviceVerificationMismatch.NotFound);
    expect(getDeviceVerificationMismatch(check({ userId: "u2" }), target)).toBe(PamDeviceVerificationMismatch.NotFound);
    expect(getDeviceVerificationMismatch(check({ accountId: "a2" }), target)).toBe(
      PamDeviceVerificationMismatch.OtherTarget
    );
    expect(getDeviceVerificationMismatch(check({ accessType: "credential" }), target)).toBe(
      PamDeviceVerificationMismatch.OtherTarget
    );
    expect(getDeviceVerificationMismatch(check({ completedAt: new Date(Date.now() - 6 * 60_000) }), target)).toBe(
      PamDeviceVerificationMismatch.Expired
    );
  });
});
