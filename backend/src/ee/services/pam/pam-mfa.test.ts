import { beforeAll, describe, expect, test, vi } from "vitest";

import { TokenType } from "@app/domains/platform/user-accounts/ce/module";
import { arrangeMfa } from "@app/domains/platform/user-accounts/ce/testing/arrange-mfa";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError } from "@app/lib/errors";

import { enforceMfa } from "./pam-mfa";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

const ACCOUNT_ID = "pam-account-1";
const CLI_SESSION_USER_AGENT = "cli";
const BROWSER_SESSION = "browser-session";

describe("enforceMfa", () => {
  const arrange = async () => {
    const arranged = arrangeMfa();
    const user = arranged.addUser();
    const cliSession = await arranged.sessionStore.insert({
      userId: user.id,
      ip: "127.0.0.1",
      userAgent: CLI_SESSION_USER_AGENT
    });
    const enforce = (tokenVersionId: string, mfaSessionId?: string) =>
      enforceMfa(
        {
          mfaSessionService: arranged.mfaSessionService,
          mfaFactorService: arranged.mfaFactorService,
          orgDAL: { findRootOrgDetails: vi.fn().mockResolvedValue({ enforceMfa: false }) } as never,
          userDAL: { findById: vi.fn().mockResolvedValue(user) } as never
        },
        {
          userId: user.id,
          orgId: "org-1",
          actorEmail: "",
          accountId: ACCOUNT_ID,
          mfaSessionId,
          tokenVersionId,
          allowCliHandoff: true
        }
      );
    return { ...arranged, user, cliSession, enforce };
  };

  test("raises an email challenge bound to the session that asked", async () => {
    const { enforce, cliSession } = await arrange();

    const error = (await enforce(cliSession.id).catch((err: unknown) => err)) as BadRequestError;

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.name).toBe("SESSION_MFA_REQUIRED");
    expect(error.details).toMatchObject({ mfaMethod: MfaMethod.EMAIL });
  });

  test("a challenge verified in the browser is accepted only from the CLI session", async () => {
    // Setup
    const { enforce, cliSession, user, mfaSessionService, oneTimeTokenService } = await arrange();
    const challenge = (await enforce(cliSession.id).catch((err: unknown) => err)) as BadRequestError;
    const { mfaSessionId } = challenge.details as { mfaSessionId: string };
    const code = await oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_MFA, userId: user.id });

    // Action
    await mfaSessionService.verifyMfaSession({
      mfaSessionId,
      userId: user.id,
      tokenVersionId: BROWSER_SESSION,
      mfaToken: code,
      mfaMethod: MfaMethod.EMAIL
    });

    // Assert
    await expect(enforce(BROWSER_SESSION, mfaSessionId)).rejects.toThrow(
      "MFA session belongs to a different login session"
    );
    await expect(enforce(cliSession.id, mfaSessionId)).resolves.toBeUndefined();
  });

  test("refuses a session that is not verified yet", async () => {
    const { enforce, cliSession } = await arrange();
    const challenge = (await enforce(cliSession.id).catch((err: unknown) => err)) as BadRequestError;
    const { mfaSessionId } = challenge.details as { mfaSessionId: string };

    await expect(enforce(cliSession.id, mfaSessionId)).rejects.toThrow("MFA session is not verified");
  });
});
