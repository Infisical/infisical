import { beforeAll, describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { toHttpError } from "@app/server/lib/domain-errors";

import { MfaStepUpResource } from "../../models/mfa-session";
import { arrangeMfa } from "../../testing/arrange-mfa";
import { ensureFactorEnrollmentStepUpMfa, ensureStepUpMfa, TStepUpDeps } from "./step-up";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

const USER_ID = "user-1";
const ORG_ID = "org-1";
const TOKEN_VERSION = "login-session-a";
const SESSION_ID = "mfa-session-1";

type TResolved = { challenge: MfaMethod; accepted: MfaMethod[] };

type TDepsPatch = {
  isStepUpRequired?: boolean;
  resolved?: TResolved;
  enrollment?: TResolved | null;
  activeSessionMethod?: MfaMethod;
  recentAuthMethod?: MfaMethod;
};

const makeDeps = (patch: TDepsPatch = {}) => {
  const mfaSessionService = {
    isMfaSessionActive: vi.fn(async ({ acceptedMfaMethods }: { acceptedMfaMethods?: MfaMethod[] }) =>
      Boolean(patch.activeSessionMethod && acceptedMfaMethods?.includes(patch.activeSessionMethod))
    ),
    hasRecentMfaAuth: vi.fn(async (_userId: string, _tokenVersionId: string, acceptedMfaMethods: MfaMethod[]) =>
      Boolean(patch.recentAuthMethod && acceptedMfaMethods.includes(patch.recentAuthMethod))
    ),
    enforceStepUpMfaLockout: vi.fn().mockResolvedValue(undefined),
    createMfaSession: vi.fn().mockResolvedValue("new-session"),
    sendStepUpMfaCode: vi.fn().mockResolvedValue(undefined),
    getStepUpMethod: vi
      .fn()
      .mockResolvedValue(patch.resolved ?? { challenge: MfaMethod.TOTP, accepted: [MfaMethod.TOTP] }),
    getFactorEnrollmentStepUpMethods: vi.fn().mockResolvedValue(patch.enrollment ?? null)
  };
  const mfaFactorService = { isStepUpRequired: vi.fn().mockResolvedValue(patch.isStepUpRequired ?? true) };
  const userService = { getProfile: vi.fn().mockResolvedValue({ id: USER_ID, email: "user@example.com" }) };
  return {
    deps: { mfaFactorService, mfaSessionService, userService } as unknown as TStepUpDeps,
    mfaSessionService,
    mfaFactorService
  };
};

const baseArgs = {
  userId: USER_ID,
  orgId: ORG_ID,
  tokenVersionId: TOKEN_VERSION,
  resourceId: MfaStepUpResource.MfaManagement,
  message: "MFA required"
};

const removalResolved: TResolved = { challenge: MfaMethod.EMAIL, accepted: [MfaMethod.TOTP, MfaMethod.EMAIL] };

describe("ensureStepUpMfa binds prior proof to the factors the action would challenge", () => {
  test("resolves the method before consulting any prior proof and passes the accepted set along", async () => {
    const { deps, mfaSessionService } = makeDeps();

    await expect(ensureStepUpMfa(deps, { ...baseArgs, mfaSessionId: SESSION_ID })).rejects.toMatchObject({
      name: "SESSION_MFA_REQUIRED",
      details: { mfaMethod: MfaMethod.TOTP }
    });

    expect(mfaSessionService.getStepUpMethod).toHaveBeenCalledWith({
      userId: USER_ID,
      orgId: ORG_ID,
      excludeMethod: undefined
    });
    expect(mfaSessionService.isMfaSessionActive).toHaveBeenCalledWith(
      expect.objectContaining({ mfaSessionId: SESSION_ID, acceptedMfaMethods: [MfaMethod.TOTP] })
    );
    expect(mfaSessionService.hasRecentMfaAuth).toHaveBeenCalledWith(USER_ID, TOKEN_VERSION, [MfaMethod.TOTP]);
  });

  test("refuses as SESSION_MFA_REQUIRED with the session id and method the client needs", async () => {
    const { deps } = makeDeps();

    const error = await ensureStepUpMfa(deps, baseArgs).catch((err: Error) => err);

    expect(error).toBeInstanceOf(RuleViolationError);
    expect(toHttpError(error as Error)).toMatchObject({
      name: "SESSION_MFA_REQUIRED",
      details: { mfaSessionId: "new-session", mfaMethod: MfaMethod.TOTP }
    });
  });

  test("a factor-removal action challenges the substitute and forwards the excluded factor", async () => {
    const { deps, mfaSessionService } = makeDeps({ resolved: removalResolved });

    await expect(ensureStepUpMfa(deps, { ...baseArgs, excludeMfaMethod: MfaMethod.TOTP })).rejects.toMatchObject({
      name: "SESSION_MFA_REQUIRED",
      details: { mfaMethod: MfaMethod.EMAIL }
    });

    expect(mfaSessionService.getStepUpMethod).toHaveBeenCalledWith({
      userId: USER_ID,
      orgId: ORG_ID,
      excludeMethod: MfaMethod.TOTP
    });
  });

  test("a session minted for the removal substitute is not accepted by other management actions", async () => {
    const { deps, mfaSessionService } = makeDeps({ activeSessionMethod: MfaMethod.EMAIL });

    await expect(ensureStepUpMfa(deps, { ...baseArgs, mfaSessionId: SESSION_ID })).rejects.toMatchObject({
      name: "SESSION_MFA_REQUIRED",
      details: { mfaMethod: MfaMethod.TOTP }
    });
    expect(mfaSessionService.createMfaSession).toHaveBeenCalledWith({
      userId: USER_ID,
      resourceId: baseArgs.resourceId,
      mfaMethod: MfaMethod.TOTP,
      initiatingTokenVersionId: TOKEN_VERSION
    });
  });

  test("a grace window opened by the removal substitute does not cover other management actions", async () => {
    const { deps } = makeDeps({ recentAuthMethod: MfaMethod.EMAIL });

    await expect(ensureStepUpMfa(deps, baseArgs)).rejects.toMatchObject({ name: "SESSION_MFA_REQUIRED" });
  });

  test("the removal action itself honours a proof of either the required method or the substitute", async () => {
    const viaSubstitute = makeDeps({ resolved: removalResolved, recentAuthMethod: MfaMethod.EMAIL });
    await expect(
      ensureStepUpMfa(viaSubstitute.deps, { ...baseArgs, excludeMfaMethod: MfaMethod.TOTP })
    ).resolves.toBeUndefined();
    expect(viaSubstitute.mfaSessionService.createMfaSession).not.toHaveBeenCalled();

    const viaRequired = makeDeps({ resolved: removalResolved, recentAuthMethod: MfaMethod.TOTP });
    await expect(
      ensureStepUpMfa(viaRequired.deps, { ...baseArgs, excludeMfaMethod: MfaMethod.TOTP })
    ).resolves.toBeUndefined();
    expect(viaRequired.mfaSessionService.createMfaSession).not.toHaveBeenCalled();
  });

  test("an explicit method override is the only factor prior proof is measured against", async () => {
    const { deps, mfaSessionService } = makeDeps({ activeSessionMethod: MfaMethod.WEBAUTHN });

    await expect(
      ensureStepUpMfa(deps, {
        ...baseArgs,
        resourceId: MfaStepUpResource.MfaActivation,
        mfaMethod: MfaMethod.WEBAUTHN,
        mfaSessionId: SESSION_ID
      })
    ).resolves.toBeUndefined();
    expect(mfaSessionService.isMfaSessionActive).toHaveBeenCalledWith(
      expect.objectContaining({ acceptedMfaMethods: [MfaMethod.WEBAUTHN] })
    );
    expect(mfaSessionService.getStepUpMethod).not.toHaveBeenCalled();
    expect(mfaSessionService.hasRecentMfaAuth).not.toHaveBeenCalled();
  });

  test("emails the code when email is the challenged method", async () => {
    const { deps, mfaSessionService } = makeDeps({
      resolved: { challenge: MfaMethod.EMAIL, accepted: [MfaMethod.EMAIL] }
    });

    await expect(ensureStepUpMfa(deps, baseArgs)).rejects.toMatchObject({ name: "SESSION_MFA_REQUIRED" });
    expect(mfaSessionService.sendStepUpMfaCode).toHaveBeenCalledWith(USER_ID, "user@example.com");
  });

  test("skips everything when no step-up is required for MFA management", async () => {
    const { deps, mfaSessionService } = makeDeps({ isStepUpRequired: false });

    await expect(ensureStepUpMfa(deps, baseArgs)).resolves.toBeUndefined();
    expect(mfaSessionService.getStepUpMethod).not.toHaveBeenCalled();
    expect(mfaSessionService.isMfaSessionActive).not.toHaveBeenCalled();
  });
});

describe("ensureFactorEnrollmentStepUpMfa", () => {
  const enrollmentArgs = { userId: USER_ID, tokenVersionId: TOKEN_VERSION };

  test("lets the first factor through without a challenge", async () => {
    const { deps, mfaSessionService } = makeDeps({ enrollment: null });

    await expect(ensureFactorEnrollmentStepUpMfa(deps, enrollmentArgs)).resolves.toBeUndefined();
    expect(mfaSessionService.createMfaSession).not.toHaveBeenCalled();
  });

  test("challenges an existing factor without needing an org", async () => {
    const { deps, mfaSessionService } = makeDeps({
      enrollment: { challenge: MfaMethod.WEBAUTHN, accepted: [MfaMethod.WEBAUTHN] }
    });

    await expect(ensureFactorEnrollmentStepUpMfa(deps, enrollmentArgs)).rejects.toMatchObject({
      name: "SESSION_MFA_REQUIRED",
      details: { mfaMethod: MfaMethod.WEBAUTHN }
    });
    expect(mfaSessionService.getFactorEnrollmentStepUpMethods).toHaveBeenCalledWith(USER_ID);
    expect(mfaSessionService.getStepUpMethod).not.toHaveBeenCalled();
    expect(mfaSessionService.hasRecentMfaAuth).toHaveBeenCalledWith(USER_ID, TOKEN_VERSION, [MfaMethod.WEBAUTHN]);
  });

  test("a recent proof of the strongest factor satisfies it", async () => {
    const { deps, mfaSessionService } = makeDeps({
      enrollment: { challenge: MfaMethod.WEBAUTHN, accepted: [MfaMethod.WEBAUTHN] },
      recentAuthMethod: MfaMethod.WEBAUTHN
    });

    await expect(ensureFactorEnrollmentStepUpMfa(deps, enrollmentArgs)).resolves.toBeUndefined();
    expect(mfaSessionService.createMfaSession).not.toHaveBeenCalled();
  });

  test("a recent proof of a weaker factor does not satisfy it", async () => {
    const { deps } = makeDeps({
      enrollment: { challenge: MfaMethod.WEBAUTHN, accepted: [MfaMethod.WEBAUTHN] },
      recentAuthMethod: MfaMethod.EMAIL
    });

    await expect(ensureFactorEnrollmentStepUpMfa(deps, enrollmentArgs)).rejects.toMatchObject({
      name: "SESSION_MFA_REQUIRED",
      details: { mfaMethod: MfaMethod.WEBAUTHN }
    });
  });
});

// Over the real session service: POST /me/mfa/enroll issues this proof and POST /me/mfa/activate runs this check.
describe("ensureStepUpMfa and the activation proof enrolling issues", () => {
  const arrangeActivationProof = async () => {
    const arranged = arrangeMfa();
    const user = arranged.addUser({ isMfaEnabled: true });
    const deps: TStepUpDeps = {
      mfaFactorService: arranged.mfaFactorService,
      mfaSessionService: arranged.mfaSessionService,
      userService: arranged.userService
    };
    const mfaSessionId = await arranged.mfaSessionService.issueVerifiedMfaSession({
      userId: user.id,
      resourceId: MfaStepUpResource.MfaActivation,
      mfaMethod: MfaMethod.TOTP,
      initiatingTokenVersionId: TOKEN_VERSION
    });
    const activationArgs = {
      userId: user.id,
      tokenVersionId: TOKEN_VERSION,
      resourceId: MfaStepUpResource.MfaActivation,
      mfaMethod: MfaMethod.TOTP,
      mfaSessionId,
      message: "MFA required"
    };
    return { deps, activationArgs };
  };

  test("enabling MFA with the enrolled method passes without a challenge", async () => {
    const { deps, activationArgs } = await arrangeActivationProof();

    await expect(ensureStepUpMfa(deps, activationArgs)).resolves.toBeUndefined();
  });

  test("the proof is refused for another method, another login session and MFA management", async () => {
    const { deps, activationArgs } = await arrangeActivationProof();
    const challenged = { name: "SESSION_MFA_REQUIRED" };

    await expect(ensureStepUpMfa(deps, { ...activationArgs, mfaMethod: MfaMethod.WEBAUTHN })).rejects.toMatchObject(
      challenged
    );
    await expect(ensureStepUpMfa(deps, { ...activationArgs, tokenVersionId: "login-session-b" })).rejects.toMatchObject(
      challenged
    );
    await expect(
      ensureStepUpMfa(deps, { ...activationArgs, resourceId: MfaStepUpResource.MfaManagement })
    ).rejects.toMatchObject(challenged);
  });
});
