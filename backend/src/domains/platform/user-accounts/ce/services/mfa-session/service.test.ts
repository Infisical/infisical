import { beforeAll, describe, expect, test, vi } from "vitest";

import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { MfaSessionStatus, MfaStepUpResource } from "../../models/mfa-session";
import { TokenType } from "../../models/one-time-token";
import { arrangeMfa, arrangeMfaScenario, ENFORCED_ORG_ID, totpCodeFromUrl } from "../../testing/arrange-mfa";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

const TOKEN_VERSION = "login-session-a";

// A pending email step-up session for a fresh user, bound to TOKEN_VERSION unless told otherwise.
const arrangePending = async ({
  resourceId = MfaStepUpResource.MfaManagement,
  initiatingTokenVersionId = TOKEN_VERSION,
  allowCliHandoff
}: { resourceId?: string; initiatingTokenVersionId?: string | null; allowCliHandoff?: boolean } = {}) => {
  const arranged = arrangeMfa();
  const user = arranged.addUser();
  const mfaSessionId = await arranged.mfaSessionService.createMfaSession({
    userId: user.id,
    resourceId,
    mfaMethod: MfaMethod.EMAIL,
    initiatingTokenVersionId: initiatingTokenVersionId ?? undefined,
    allowCliHandoff
  });
  return { ...arranged, user, mfaSessionId };
};

const verifyWithEmailCode = async (
  arranged: Awaited<ReturnType<typeof arrangePending>>,
  tokenVersionId: string = TOKEN_VERSION
) => {
  const code = await arranged.oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_MFA, userId: arranged.user.id });
  return arranged.mfaSessionService.verifyMfaSession({
    mfaSessionId: arranged.mfaSessionId,
    userId: arranged.user.id,
    tokenVersionId,
    mfaToken: code,
    mfaMethod: MfaMethod.EMAIL
  });
};

describe("MfaSessionService.isMfaSessionActive binding guard", () => {
  const activeArgs = (arranged: Awaited<ReturnType<typeof arrangePending>>) => ({
    mfaSessionId: arranged.mfaSessionId,
    userId: arranged.user.id,
    resourceId: MfaStepUpResource.MfaManagement,
    tokenVersionId: TOKEN_VERSION
  });

  test("accepts a matching active session", async () => {
    const arranged = await arrangePending();
    await verifyWithEmailCode(arranged);

    await expect(arranged.mfaSessionService.isMfaSessionActive(activeArgs(arranged))).resolves.toBe(true);
  });

  test("rejects a missing session", async () => {
    const arranged = await arrangePending();
    await verifyWithEmailCode(arranged);
    await arranged.mfaSessionService.deleteMfaSession(arranged.mfaSessionId);

    await expect(arranged.mfaSessionService.isMfaSessionActive(activeArgs(arranged))).resolves.toBe(false);
  });

  test("rejects a session belonging to another user", async () => {
    const arranged = await arrangePending();
    await verifyWithEmailCode(arranged);

    await expect(
      arranged.mfaSessionService.isMfaSessionActive({ ...activeArgs(arranged), userId: "someone-else" })
    ).resolves.toBe(false);
  });

  test("rejects replay against a different resource", async () => {
    const arranged = await arrangePending({ resourceId: MfaStepUpResource.MfaActivation });
    await verifyWithEmailCode(arranged);

    await expect(arranged.mfaSessionService.isMfaSessionActive(activeArgs(arranged))).resolves.toBe(false);
  });

  test("rejects a session that has not been verified", async () => {
    const arranged = await arrangePending();

    await expect(arranged.mfaSessionService.isMfaSessionActive(activeArgs(arranged))).resolves.toBe(false);
  });

  test("rejects a session bound to a different login session", async () => {
    const arranged = await arrangePending({ initiatingTokenVersionId: "login-session-b" });
    await verifyWithEmailCode(arranged, "login-session-b");

    await expect(arranged.mfaSessionService.isMfaSessionActive(activeArgs(arranged))).resolves.toBe(false);
  });

  test("accepts a legacy session with no bound login session", async () => {
    const arranged = await arrangePending({ initiatingTokenVersionId: null });
    await verifyWithEmailCode(arranged);

    await expect(arranged.mfaSessionService.isMfaSessionActive(activeArgs(arranged))).resolves.toBe(true);
  });

  test("rejects replay of a proof against an action that would not challenge that factor", async () => {
    const arranged = await arrangePending();
    await verifyWithEmailCode(arranged);

    await expect(
      arranged.mfaSessionService.isMfaSessionActive({ ...activeArgs(arranged), acceptedMfaMethods: [MfaMethod.TOTP] })
    ).resolves.toBe(false);
  });

  test("accepts a proof of a factor the action would challenge", async () => {
    const arranged = await arrangePending();
    await verifyWithEmailCode(arranged);

    await expect(
      arranged.mfaSessionService.isMfaSessionActive({
        ...activeArgs(arranged),
        acceptedMfaMethods: [MfaMethod.TOTP, MfaMethod.EMAIL]
      })
    ).resolves.toBe(true);
  });
});

describe("MfaSessionService.issueVerifiedMfaSession", () => {
  const arrangeIssued = async () => {
    const arranged = arrangeMfa();
    const user = arranged.addUser();
    const mfaSessionId = await arranged.mfaSessionService.issueVerifiedMfaSession({
      userId: user.id,
      resourceId: MfaStepUpResource.MfaActivation,
      mfaMethod: MfaMethod.TOTP,
      initiatingTokenVersionId: TOKEN_VERSION
    });
    const guard = {
      mfaSessionId,
      userId: user.id,
      resourceId: MfaStepUpResource.MfaActivation,
      tokenVersionId: TOKEN_VERSION,
      acceptedMfaMethods: [MfaMethod.TOTP]
    };
    return { ...arranged, guard };
  };

  test("authorizes the resource, factor and login session it was issued for without a challenge", async () => {
    const { mfaSessionService, guard } = await arrangeIssued();

    await expect(mfaSessionService.isMfaSessionActive(guard)).resolves.toBe(true);
  });

  test("is refused by another resource, another factor or another login session", async () => {
    const { mfaSessionService, guard } = await arrangeIssued();

    await expect(
      mfaSessionService.isMfaSessionActive({ ...guard, resourceId: MfaStepUpResource.MfaManagement })
    ).resolves.toBe(false);
    await expect(
      mfaSessionService.isMfaSessionActive({ ...guard, acceptedMfaMethods: [MfaMethod.WEBAUTHN] })
    ).resolves.toBe(false);
    await expect(mfaSessionService.isMfaSessionActive({ ...guard, tokenVersionId: "login-session-b" })).resolves.toBe(
      false
    );
  });
});

describe("MfaSessionService.verifyMfaSession", () => {
  test("rejects verification from a different login session", async () => {
    const arranged = await arrangePending();

    await expect(verifyWithEmailCode(arranged, "login-session-b")).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("flips a pending session to active and records the proven factor for MFA management", async () => {
    const arranged = await arrangePending();

    await expect(verifyWithEmailCode(arranged)).resolves.toMatchObject({ success: true });

    const session = await arranged.mfaSessionService.getMfaSession(arranged.mfaSessionId);
    expect(session?.status).toBe(MfaSessionStatus.ACTIVE);
    await expect(
      arranged.mfaSessionService.hasRecentMfaAuth(arranged.user.id, TOKEN_VERSION, [MfaMethod.EMAIL])
    ).resolves.toBe(true);
  });

  test("does not record recent auth for a session guarding another resource", async () => {
    const arranged = await arrangePending({ resourceId: "pam-account-1" });

    await verifyWithEmailCode(arranged);

    await expect(
      arranged.mfaSessionService.hasRecentMfaAuth(arranged.user.id, TOKEN_VERSION, [MfaMethod.EMAIL])
    ).resolves.toBe(false);
  });

  test("a wrong code is refused as an invalid code and the session stays pending", async () => {
    const arranged = await arrangePending();

    const error = await arranged.mfaSessionService
      .verifyMfaSession({
        mfaSessionId: arranged.mfaSessionId,
        userId: arranged.user.id,
        tokenVersionId: TOKEN_VERSION,
        mfaToken: "000000",
        mfaMethod: MfaMethod.EMAIL
      })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(RuleViolationError);
    expect((error as RuleViolationError).message).toBe("Invalid MFA code");
    expect((await arranged.mfaSessionService.getMfaSession(arranged.mfaSessionId))?.status).toBe(
      MfaSessionStatus.PENDING
    );
  });

  test("a code is good once", async () => {
    const arranged = await arrangePending();
    const code = await arranged.oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_MFA,
      userId: arranged.user.id
    });
    const verify = () =>
      arranged.mfaSessionService.verifyMfaSession({
        mfaSessionId: arranged.mfaSessionId,
        userId: arranged.user.id,
        tokenVersionId: TOKEN_VERSION,
        mfaToken: code,
        mfaMethod: MfaMethod.EMAIL
      });

    await verify();

    await expect(verify()).rejects.toBeInstanceOf(RuleViolationError);
  });

  test("refuses a method other than the one the session challenges", async () => {
    const arranged = await arrangePending();

    await expect(
      arranged.mfaSessionService.verifyMfaSession({
        mfaSessionId: arranged.mfaSessionId,
        userId: arranged.user.id,
        tokenVersionId: TOKEN_VERSION,
        mfaToken: "123456",
        mfaMethod: MfaMethod.TOTP
      })
    ).rejects.toThrow("MFA method does not match the session");
  });

  test("refuses an unknown or expired session", async () => {
    const arranged = await arrangePending();

    await expect(
      arranged.mfaSessionService.verifyMfaSession({
        mfaSessionId: "missing",
        userId: arranged.user.id,
        tokenVersionId: TOKEN_VERSION,
        mfaToken: "123456",
        mfaMethod: MfaMethod.EMAIL
      })
    ).rejects.toBeInstanceOf(RuleViolationError);
  });

  test("refuses a session that belongs to another user", async () => {
    const arranged = await arrangePending();

    await expect(
      arranged.mfaSessionService.verifyMfaSession({
        mfaSessionId: arranged.mfaSessionId,
        userId: arranged.addUser().id,
        tokenVersionId: TOKEN_VERSION,
        mfaToken: "123456",
        mfaMethod: MfaMethod.EMAIL
      })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("verifies an authenticator app code", async () => {
    // Setup
    const arranged = arrangeMfa();
    const user = arranged.addUser();
    const { otpUrl } = await arranged.mfaFactorService.registerTotp(user.id);
    await arranged.mfaFactorService.verifyTotpConfig({ userId: user.id, totp: totpCodeFromUrl(otpUrl) });
    const mfaSessionId = await arranged.mfaSessionService.createMfaSession({
      userId: user.id,
      resourceId: MfaStepUpResource.MfaManagement,
      mfaMethod: MfaMethod.TOTP,
      initiatingTokenVersionId: TOKEN_VERSION
    });

    // Action
    const result = await arranged.mfaSessionService.verifyMfaSession({
      mfaSessionId,
      userId: user.id,
      tokenVersionId: TOKEN_VERSION,
      mfaToken: totpCodeFromUrl(otpUrl),
      mfaMethod: MfaMethod.TOTP
    });

    // Assert
    expect(result.success).toBe(true);
    expect((await arranged.mfaSessionService.getMfaSession(mfaSessionId))?.status).toBe(MfaSessionStatus.ACTIVE);
  });

  test("locks the user out after too many wrong codes", async () => {
    const arranged = await arrangePending();
    const attempt = () =>
      arranged.mfaSessionService
        .verifyMfaSession({
          mfaSessionId: arranged.mfaSessionId,
          userId: arranged.user.id,
          tokenVersionId: TOKEN_VERSION,
          mfaToken: "000000",
          mfaMethod: MfaMethod.EMAIL
        })
        .catch((err: unknown) => err);

    for (let count = 0; count < 5; count += 1) {
      // eslint-disable-next-line no-await-in-loop
      await attempt();
    }

    const error = await attempt();
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect((error as PermissionDeniedError).name).toBe("UserLocked");
    await expect(arranged.mfaSessionService.enforceStepUpMfaLockout(arranged.user.id)).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
  });
});

describe("MfaSessionService.sendStepUpMfaCode", () => {
  test("mails a code and throttles a second request", async () => {
    const arranged = arrangeMfa();
    const user = arranged.addUser();

    await arranged.mfaSessionService.sendStepUpMfaCode(user.id, "user@example.com");
    await arranged.mfaSessionService.sendStepUpMfaCode(user.id, "user@example.com");

    expect(arranged.mailer.sent).toHaveLength(1);
    expect(arranged.mailer.sent[0]).toMatchObject({
      template: SmtpTemplates.EmailMfa,
      recipients: ["user@example.com"]
    });
  });
});

describe("MfaSessionService completing a challenge from another login session", () => {
  const browserSession = "browser-session";

  const arrangeCliChallenge = async ({
    initiatingUserAgent,
    allowCliHandoff = true
  }: { initiatingUserAgent?: string; allowCliHandoff?: boolean } = {}) => {
    const arranged = arrangeMfa();
    const user = arranged.addUser();
    const initiating = initiatingUserAgent
      ? await arranged.sessionStore.insert({ userId: user.id, ip: "127.0.0.1", userAgent: initiatingUserAgent })
      : null;
    const mfaSessionId = await arranged.mfaSessionService.createMfaSession({
      userId: user.id,
      resourceId: MfaStepUpResource.MfaManagement,
      mfaMethod: MfaMethod.EMAIL,
      initiatingTokenVersionId: initiating?.id ?? TOKEN_VERSION,
      allowCliHandoff
    });
    return { ...arranged, user, mfaSessionId };
  };

  const verifyFromBrowser = async (arranged: Awaited<ReturnType<typeof arrangeCliChallenge>>) => {
    const code = await arranged.oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_MFA,
      userId: arranged.user.id
    });
    return arranged.mfaSessionService.verifyMfaSession({
      mfaSessionId: arranged.mfaSessionId,
      userId: arranged.user.id,
      tokenVersionId: browserSession,
      mfaToken: code,
      mfaMethod: MfaMethod.EMAIL
    });
  };

  const statusFromBrowser = (arranged: Awaited<ReturnType<typeof arrangeCliChallenge>>) =>
    arranged.mfaSessionService.getMfaSessionStatus({
      mfaSessionId: arranged.mfaSessionId,
      userId: arranged.user.id,
      tokenVersionId: browserSession
    });

  test("lets the user's browser complete a challenge raised by their CLI session", async () => {
    const arranged = await arrangeCliChallenge({ initiatingUserAgent: "cli" });

    await expect(statusFromBrowser(arranged)).resolves.toEqual({
      status: MfaSessionStatus.PENDING,
      mfaMethod: MfaMethod.EMAIL
    });
    await expect(verifyFromBrowser(arranged)).resolves.toMatchObject({ success: true });
  });

  test("keeps step-up challenges raised by a CLI session bound to that session", async () => {
    const arranged = await arrangeCliChallenge({ initiatingUserAgent: "cli", allowCliHandoff: false });

    await expect(statusFromBrowser(arranged)).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(verifyFromBrowser(arranged)).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("rejects a challenge raised by another browser session", async () => {
    const arranged = await arrangeCliChallenge({ initiatingUserAgent: "Mozilla/5.0" });

    await expect(statusFromBrowser(arranged)).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(verifyFromBrowser(arranged)).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("rejects a challenge whose initiating session no longer exists", async () => {
    const arranged = await arrangeCliChallenge();

    await expect(statusFromBrowser(arranged)).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("reports an unknown session as not found", async () => {
    const arranged = await arrangeCliChallenge();

    await expect(
      arranged.mfaSessionService.getMfaSessionStatus({
        mfaSessionId: "missing",
        userId: arranged.user.id,
        tokenVersionId: browserSession
      })
    ).rejects.toBeInstanceOf(EntityNotFoundError);
  });
});

describe("MfaSessionService.getStepUpMethod", () => {
  test("challenges the org-enforced method and accepts nothing else", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.EMAIL },
      orgs: [{ id: ENFORCED_ORG_ID, enforceMfa: true, allowedMfaMethods: [MfaMethod.WEBAUTHN] }]
    });

    await expect(mfaSessionService.getStepUpMethod({ userId: user.id, orgId: ENFORCED_ORG_ID })).resolves.toEqual({
      challenge: MfaMethod.WEBAUTHN,
      accepted: [MfaMethod.WEBAUTHN]
    });
  });

  test("reads enforcement off the root org when the session is scoped to a sub-org", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.EMAIL },
      orgs: [
        { id: "sub-org", rootOrgId: ENFORCED_ORG_ID },
        { id: ENFORCED_ORG_ID, enforceMfa: true, allowedMfaMethods: [MfaMethod.WEBAUTHN] }
      ]
    });

    await expect(mfaSessionService.getStepUpMethod({ userId: user.id, orgId: "sub-org" })).resolves.toEqual({
      challenge: MfaMethod.WEBAUTHN,
      accepted: [MfaMethod.WEBAUTHN]
    });
  });

  test("substitutes another configured factor for the one being removed", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.TOTP },
      orgs: [{ id: ENFORCED_ORG_ID }],
      hasTotp: true,
      passkeyCount: 1
    });

    await expect(
      mfaSessionService.getStepUpMethod({ userId: user.id, orgId: ENFORCED_ORG_ID, excludeMethod: MfaMethod.TOTP })
    ).resolves.toEqual({ challenge: MfaMethod.WEBAUTHN, accepted: [MfaMethod.TOTP, MfaMethod.WEBAUTHN] });
  });

  test("still challenges a factor one of the user's orgs enforces, even while removing it", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.TOTP },
      memberOrgIds: [ENFORCED_ORG_ID],
      orgs: [{ id: ENFORCED_ORG_ID, enforceMfa: true, allowedMfaMethods: [MfaMethod.TOTP] }],
      hasTotp: true,
      passkeyCount: 1
    });

    await expect(
      mfaSessionService.getStepUpMethod({ userId: user.id, orgId: ENFORCED_ORG_ID, excludeMethod: MfaMethod.TOTP })
    ).resolves.toEqual({ challenge: MfaMethod.TOTP, accepted: [MfaMethod.TOTP] });
  });

  test("challenges a factor another org enforces even when the current org asks for less", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.EMAIL },
      memberOrgIds: ["loose-org", ENFORCED_ORG_ID],
      orgs: [
        { id: "loose-org", enforceMfa: false },
        { id: ENFORCED_ORG_ID, enforceMfa: true, allowedMfaMethods: [MfaMethod.TOTP] }
      ],
      hasTotp: true
    });

    await expect(
      mfaSessionService.getStepUpMethod({ userId: user.id, orgId: "loose-org", excludeMethod: MfaMethod.TOTP })
    ).resolves.toEqual({ challenge: MfaMethod.TOTP, accepted: [MfaMethod.TOTP] });
  });

  test("keeps the required method when no substitute is configured", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.TOTP },
      orgs: [{ id: ENFORCED_ORG_ID }],
      hasTotp: true,
      smtp: false
    });

    await expect(
      mfaSessionService.getStepUpMethod({ userId: user.id, orgId: ENFORCED_ORG_ID, excludeMethod: MfaMethod.TOTP })
    ).resolves.toEqual({ challenge: MfaMethod.TOTP, accepted: [MfaMethod.TOTP] });
  });

  test("accepts any method the org allows and the user has set up, challenging the preferred one", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.TOTP },
      orgs: [{ id: ENFORCED_ORG_ID, enforceMfa: true, allowedMfaMethods: [MfaMethod.TOTP, MfaMethod.WEBAUTHN] }],
      hasTotp: true,
      passkeyCount: 1
    });

    await expect(mfaSessionService.getStepUpMethod({ userId: user.id, orgId: ENFORCED_ORG_ID })).resolves.toEqual({
      challenge: MfaMethod.TOTP,
      accepted: [MfaMethod.WEBAUTHN, MfaMethod.TOTP]
    });
  });

  test("challenges the strongest allowed method when the preferred one is not allowed", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.WEBAUTHN },
      orgs: [{ id: ENFORCED_ORG_ID, enforceMfa: true, allowedMfaMethods: [MfaMethod.EMAIL, MfaMethod.TOTP] }],
      hasTotp: true,
      passkeyCount: 1
    });

    await expect(mfaSessionService.getStepUpMethod({ userId: user.id, orgId: ENFORCED_ORG_ID })).resolves.toEqual({
      challenge: MfaMethod.TOTP,
      accepted: [MfaMethod.TOTP, MfaMethod.EMAIL]
    });
  });

  test("substitutes another allowed factor, not a stronger one the org does not allow, for the one being removed", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.TOTP },
      memberOrgIds: [ENFORCED_ORG_ID],
      orgs: [{ id: ENFORCED_ORG_ID, enforceMfa: true, allowedMfaMethods: [MfaMethod.TOTP, MfaMethod.EMAIL] }],
      hasTotp: true,
      passkeyCount: 1
    });

    await expect(
      mfaSessionService.getStepUpMethod({ userId: user.id, orgId: ENFORCED_ORG_ID, excludeMethod: MfaMethod.TOTP })
    ).resolves.toEqual({ challenge: MfaMethod.EMAIL, accepted: [MfaMethod.TOTP, MfaMethod.EMAIL] });
  });

  test("never lets a weaker org's method prove removal of a factor a stricter org accepts", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.EMAIL },
      memberOrgIds: ["email-org", ENFORCED_ORG_ID],
      orgs: [
        { id: "email-org", enforceMfa: true, allowedMfaMethods: [MfaMethod.EMAIL] },
        { id: ENFORCED_ORG_ID, enforceMfa: true, allowedMfaMethods: [MfaMethod.WEBAUTHN, MfaMethod.TOTP] }
      ],
      hasTotp: true,
      passkeyCount: 1
    });

    await expect(
      mfaSessionService.getStepUpMethod({ userId: user.id, orgId: "email-org", excludeMethod: MfaMethod.WEBAUTHN })
    ).resolves.toEqual({ challenge: MfaMethod.TOTP, accepted: [MfaMethod.WEBAUTHN, MfaMethod.TOTP] });
  });

  test("challenges the factor being removed when no other allowed one is set up", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.EMAIL },
      memberOrgIds: [ENFORCED_ORG_ID],
      orgs: [{ id: ENFORCED_ORG_ID, enforceMfa: true, allowedMfaMethods: [MfaMethod.TOTP, MfaMethod.WEBAUTHN] }],
      hasTotp: true
    });

    await expect(
      mfaSessionService.getStepUpMethod({ userId: user.id, orgId: ENFORCED_ORG_ID, excludeMethod: MfaMethod.TOTP })
    ).resolves.toEqual({ challenge: MfaMethod.TOTP, accepted: [MfaMethod.TOTP] });
  });
});

describe("MfaSessionService.getFactorEnrollmentStepUpMethods", () => {
  const passkeyEnforcingOrg = { id: ENFORCED_ORG_ID, enforceMfa: true, allowedMfaMethods: [MfaMethod.WEBAUTHN] };

  test("a first factor needs an email code, even when no login asks for email", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      memberOrgIds: [ENFORCED_ORG_ID],
      orgs: [passkeyEnforcingOrg]
    });

    await expect(mfaSessionService.getFactorEnrollmentStepUpMethods(user.id)).resolves.toEqual({
      challenge: MfaMethod.EMAIL,
      accepted: [MfaMethod.EMAIL]
    });
  });

  test("lets an account with no address enroll its first factor unchallenged", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { email: null },
      memberOrgIds: [ENFORCED_ORG_ID],
      orgs: [passkeyEnforcingOrg]
    });

    await expect(mfaSessionService.getFactorEnrollmentStepUpMethods(user.id)).resolves.toBeNull();
  });

  test("proves with a passkey when the user has one, not a preferred email", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.EMAIL },
      memberOrgIds: [ENFORCED_ORG_ID],
      orgs: [passkeyEnforcingOrg],
      passkeyCount: 1
    });

    await expect(mfaSessionService.getFactorEnrollmentStepUpMethods(user.id)).resolves.toEqual({
      challenge: MfaMethod.WEBAUTHN,
      accepted: [MfaMethod.WEBAUTHN]
    });
  });

  test("proves with a passkey over an authenticator app the user prefers", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.TOTP },
      memberOrgIds: [ENFORCED_ORG_ID, "totp-org"],
      orgs: [passkeyEnforcingOrg, { id: "totp-org", enforceMfa: true, allowedMfaMethods: [MfaMethod.TOTP] }],
      hasTotp: true,
      passkeyCount: 1
    });

    await expect(mfaSessionService.getFactorEnrollmentStepUpMethods(user.id)).resolves.toEqual({
      challenge: MfaMethod.WEBAUTHN,
      accepted: [MfaMethod.WEBAUTHN]
    });
  });

  test("an email-only org can't prove a new factor for a passkey user", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      memberOrgIds: ["strict-org", "email-org"],
      orgs: [
        { id: "strict-org", enforceMfa: true, allowedMfaMethods: [MfaMethod.WEBAUTHN, MfaMethod.TOTP] },
        { id: "email-org", enforceMfa: true, allowedMfaMethods: [MfaMethod.EMAIL] }
      ],
      passkeyCount: 1
    });

    await expect(mfaSessionService.getFactorEnrollmentStepUpMethods(user.id)).resolves.toEqual({
      challenge: MfaMethod.WEBAUTHN,
      accepted: [MfaMethod.WEBAUTHN]
    });
  });

  test("proves with an authenticator app when the user has no passkey", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.EMAIL },
      memberOrgIds: [ENFORCED_ORG_ID],
      orgs: [{ id: ENFORCED_ORG_ID, enforceMfa: true, allowedMfaMethods: [MfaMethod.TOTP, MfaMethod.EMAIL] }],
      hasTotp: true
    });

    await expect(mfaSessionService.getFactorEnrollmentStepUpMethods(user.id)).resolves.toEqual({
      challenge: MfaMethod.TOTP,
      accepted: [MfaMethod.TOTP]
    });
  });

  test("does not count email when SMTP cannot deliver a code", async () => {
    const { mfaSessionService, user } = await arrangeMfaScenario({
      userRow: { isMfaEnabled: true, selectedMfaMethod: MfaMethod.EMAIL },
      smtp: false
    });

    await expect(mfaSessionService.getFactorEnrollmentStepUpMethods(user.id)).resolves.toBeNull();
  });

  test("refuses an unknown user", async () => {
    const { mfaSessionService } = arrangeMfa();

    await expect(mfaSessionService.getFactorEnrollmentStepUpMethods("missing")).rejects.toBeInstanceOf(
      EntityNotFoundError
    );
  });
});
