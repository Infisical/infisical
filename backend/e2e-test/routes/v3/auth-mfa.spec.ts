import crypto from "node:crypto";

import { packRules } from "@casl/ability/extra";
import jwt, { decode } from "jsonwebtoken";

import { OrgMembershipRole, TableName } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";
import { AuthMethod, AuthTokenType, MfaMethod } from "@app/lib/auth/actor-types";
import { SsoMfaTrust } from "@app/domains/platform/user-accounts/ce/module";

import { TTestSmtpService } from "../../mocks/smtp";
import { loginUser, selectOrg } from "../../testUtils/auth";
import { overrideLicenseFeatures } from "../../testUtils/license";
import { addUserMembership, createUser, createUserAccessToken, deleteUsers } from "../../testUtils/users";

describe("Auth MFA V3", () => {
  const smtp = () => (globalThis as unknown as { testSmtp: TTestSmtpService }).testSmtp;
  const db = () => (globalThis as unknown as { testDb: import("knex").Knex }).testDb;

  beforeAll(async () => {
    await db()(TableName.Organization).where({ id: seedData1.organization.id }).update({
      enforceMfa: true
    });
  });

  afterAll(async () => {
    await db()(TableName.Organization).where({ id: seedData1.organization.id }).update({
      enforceMfa: false
    });
  });

  beforeEach(() => {
    smtp().clear();
  });

  test("Select-org with MFA enforced returns MFA token", async () => {
    const { accessToken } = await loginUser(seedData1.email, seedData1.password);

    const { statusCode, payload } = await selectOrg(accessToken, seedData1.organization.id);

    expect(statusCode).toBe(200);
    expect(payload.isMfaEnabled).toBe(true);
    expect(payload.mfaMethod).toBe(MfaMethod.EMAIL);
    expect(payload).toHaveProperty("token");
  });

  test("MFA token contains email claim", async () => {
    const { accessToken } = await loginUser(seedData1.email, seedData1.password);

    const { payload } = await selectOrg(accessToken, seedData1.organization.id);
    const decoded = decode(payload.token) as Record<string, unknown>;

    expect(decoded.email).toBe(seedData1.email);
  });

  test("Verify MFA with correct code succeeds", async () => {
    const { accessToken } = await loginUser(seedData1.email, seedData1.password);

    const { payload: mfaPayload } = await selectOrg(accessToken, seedData1.organization.id);
    expect(mfaPayload.isMfaEnabled).toBe(true);

    // Extract the MFA code from the emailed message
    const lastEmail = smtp().getLastEmail();
    expect(lastEmail).toBeDefined();
    const mfaCode = (lastEmail?.substitutions as Record<string, string>)?.code;
    expect(mfaCode).toBeDefined();

    // Verify MFA
    const res = await testServer.inject({
      method: "POST",
      url: "/api/v2/auth/mfa/verify",
      headers: {
        authorization: `Bearer ${mfaPayload.token}`
      },
      body: {
        mfaToken: mfaCode,
        mfaMethod: MfaMethod.EMAIL
      }
    });

    expect(res.statusCode).toBe(200);
    const verifyPayload = res.json();
    expect(verifyPayload).toHaveProperty("token");
  });

  test("Verify MFA with wrong code fails", async () => {
    const { accessToken } = await loginUser(seedData1.email, seedData1.password);

    const { payload: mfaPayload } = await selectOrg(accessToken, seedData1.organization.id);
    expect(mfaPayload.isMfaEnabled).toBe(true);

    const res = await testServer.inject({
      method: "POST",
      url: "/api/v2/auth/mfa/verify",
      headers: {
        authorization: `Bearer ${mfaPayload.token}`
      },
      body: {
        mfaToken: "000000",
        mfaMethod: MfaMethod.EMAIL
      }
    });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  // Signs the org-less session directly; the callback deriving the verdict is in auth-idp.spec.ts.
  describe("identity provider MFA signal", () => {
    const rootOrgId = seedData1.organization.id;
    let restoreLicense: () => void;

    const signSsoSession = async (authMethod: AuthMethod, idpMfaOrgId?: string, organizationId?: string) => {
      const [session] = await db()(TableName.AuthTokenSession)
        .insert({
          userId: seedData1.id,
          ip: "127.0.0.1",
          userAgent: "e2e-idp-mfa-signal",
          accessVersion: 1,
          refreshVersion: 1,
          lastUsed: new Date()
        } as never)
        .returning("*");

      return jwt.sign(
        {
          authTokenType: AuthTokenType.ACCESS_TOKEN,
          authMethod,
          userId: seedData1.id,
          tokenVersionId: session.id,
          accessVersion: 1,
          ...(idpMfaOrgId && { idpMfaOrgId }),
          ...(organizationId && { organizationId })
        },
        process.env.AUTH_SECRET as string,
        { expiresIn: "1h" }
      );
    };

    const setSsoMfaTrust = (ssoMfaTrust: SsoMfaTrust) =>
      db()(TableName.Organization).where({ id: rootOrgId }).update({ ssoMfaTrust });

    const updateSsoSettings = (body: Record<string, unknown>) =>
      testServer.inject({
        method: "PATCH",
        url: "/api/v1/organization/sso-settings",
        headers: { authorization: `Bearer ${jwtAuthToken}` },
        body
      });

    beforeAll(() => {
      restoreLicense = overrideLicenseFeatures({ enforceMfa: true });
    });

    afterAll(async () => {
      restoreLicense();
      await setSsoMfaTrust(SsoMfaTrust.None);
    });

    test.each([AuthMethod.OKTA_SAML, AuthMethod.OIDC])(
      "a signalled %s session skips the prompt when the org trusts the signal",
      async (authMethod) => {
        await setSsoMfaTrust(SsoMfaTrust.Signal);

        const { payload } = await selectOrg(await signSsoSession(authMethod, rootOrgId), rootOrgId);

        expect(payload.isMfaEnabled).toBe(false);
        expect(decode(payload.token)).toMatchObject({ organizationId: rootOrgId, idpMfaOrgId: rootOrgId });
      }
    );

    test("an SSO session that carried no signal still gets the prompt", async () => {
      await setSsoMfaTrust(SsoMfaTrust.Signal);

      const { payload } = await selectOrg(await signSsoSession(AuthMethod.OKTA_SAML), rootOrgId);

      expect(payload.isMfaEnabled).toBe(true);
      expect(payload.mfaMethod).toBe(MfaMethod.EMAIL);
    });

    test("the root org's proof also covers its sub-organizations", async () => {
      await setSsoMfaTrust(SsoMfaTrust.Signal);
      const [subOrg] = await db()(TableName.Organization)
        .insert({
          name: `idp-mfa-${crypto.randomUUID()}`,
          slug: `idp-mfa-${crypto.randomUUID()}`,
          rootOrgId,
          parentOrgId: rootOrgId,
          enforceMfa: true
        })
        .returning("*");
      try {
        await addUserMembership({ userId: seedData1.id, orgId: subOrg.id, role: OrgMembershipRole.Member });

        const { payload } = await selectOrg(await signSsoSession(AuthMethod.OKTA_SAML, rootOrgId), subOrg.id);

        expect(payload.isMfaEnabled).toBe(false);
        expect(decode(payload.token)).toMatchObject({
          organizationId: rootOrgId,
          subOrganizationId: subOrg.id,
          idpMfaOrgId: rootOrgId
        });
      } finally {
        await db()(TableName.Organization).where({ id: subOrg.id }).del();
      }
    });

    test("a proof produced by another organization's IdP still gets the prompt", async () => {
      await setSsoMfaTrust(SsoMfaTrust.Signal);

      const { payload } = await selectOrg(await signSsoSession(AuthMethod.OKTA_SAML, crypto.randomUUID()), rootOrgId);

      expect(payload.isMfaEnabled).toBe(true);
    });

    test("a password session on the same org still gets the prompt", async () => {
      await setSsoMfaTrust(SsoMfaTrust.Signal);
      const { accessToken } = await loginUser(seedData1.email, seedData1.password);

      const { payload } = await selectOrg(accessToken, rootOrgId);

      expect(payload.isMfaEnabled).toBe(true);
    });

    test("the signal is ignored while the org requires Infisical MFA", async () => {
      await setSsoMfaTrust(SsoMfaTrust.None);

      const { payload } = await selectOrg(await signSsoSession(AuthMethod.OKTA_SAML, rootOrgId), rootOrgId);

      expect(payload.isMfaEnabled).toBe(true);
    });

    describe("OAuth consent", () => {
      const redirectUri = "https://app.example.com/callback";
      let client: { id: string; clientId: string };

      const consent = (token: string) =>
        testServer.inject({
          method: "POST",
          url: "/api/v1/oauth/authorize/consent",
          headers: { authorization: `Bearer ${token}` },
          body: { client_id: client.clientId, redirect_uri: redirectUri }
        });

      beforeAll(async () => {
        const res = await testServer.inject({
          method: "POST",
          url: "/api/v1/oauth/clients",
          headers: { authorization: `Bearer ${jwtAuthToken}` },
          body: { name: `idp-mfa-${crypto.randomUUID()}`, redirectUris: [redirectUri] }
        });
        expect(res.statusCode).toBe(200);
        client = res.json().client;
      });

      afterAll(async () => {
        await testServer.inject({
          method: "DELETE",
          url: `/api/v1/oauth/clients/${client.id}`,
          headers: { authorization: `Bearer ${jwtAuthToken}` }
        });
      });

      test("a session the IdP signal let in is not refused when authorizing an application", async () => {
        await setSsoMfaTrust(SsoMfaTrust.Signal);

        const res = await consent(await signSsoSession(AuthMethod.OKTA_SAML, rootOrgId, rootOrgId));

        expect(res.statusCode).toBe(200);
        expect(new URL(res.json().callbackUrl).searchParams.get("code")).toBeTruthy();
      });

      test("the same session is refused once the org stops trusting the signal", async () => {
        await setSsoMfaTrust(SsoMfaTrust.None);

        const res = await consent(await signSsoSession(AuthMethod.OKTA_SAML, rootOrgId, rootOrgId));

        expect(res.statusCode).toBe(401);
        expect(res.json().message).toMatch(/Multi-factor authentication is required/);
      });
    });

    // Written straight to the table because the e2e license mock reports `rbac: false`, so the custom-role
    // routes refuse to create one.
    test("changing the setting needs the SSO edit permission, not just settings edit", async () => {
      const { userId } = await createUser("sso-mfa-trust");
      const [role] = await db()(TableName.Role)
        .insert({
          name: `settings-only-${crypto.randomUUID()}`,
          slug: `settings-only-${crypto.randomUUID()}`,
          orgId: rootOrgId,
          permissions: JSON.stringify(packRules([{ subject: "settings", action: ["read", "edit"] }]))
        })
        .returning("id");
      try {
        const membershipId = await addUserMembership({ userId, orgId: rootOrgId, role: OrgMembershipRole.Member });
        await db()(TableName.MembershipRole).where({ membershipId }).delete();
        await db()(TableName.MembershipRole).insert({ membershipId, role: "custom", customRoleId: role.id });
        const token = await createUserAccessToken({ userId, orgId: rootOrgId });
        const patch = (url: string, body: Record<string, unknown>) =>
          testServer.inject({
            method: "PATCH",
            url,
            headers: { authorization: `Bearer ${token}` },
            body
          });

        expect(
          (await patch(`/api/v1/organization/${rootOrgId}`, { name: seedData1.organization.name })).statusCode
        ).toBe(200);
        expect((await patch("/api/v1/organization/sso-settings", { ssoMfaTrust: SsoMfaTrust.None })).statusCode).toBe(
          403
        );
      } finally {
        await deleteUsers([userId]);
        await db()(TableName.Role).where({ id: role.id }).del();
      }
    });

    test("the setting can be turned on before any SSO configuration exists, like the bypass toggle", async () => {
      const res = await updateSsoSettings({ ssoMfaTrust: SsoMfaTrust.Signal });

      expect(res.statusCode).toBe(200);
      expect(res.json().ssoSettings.ssoMfaTrust).toBe(SsoMfaTrust.Signal);
    });

    test("the signal also covers personal MFA when the org enforces it", async () => {
      await setSsoMfaTrust(SsoMfaTrust.Signal);
      await db()(TableName.Users).where({ id: seedData1.id }).update({ isMfaEnabled: true });
      try {
        const { payload } = await selectOrg(await signSsoSession(AuthMethod.OKTA_SAML, rootOrgId), rootOrgId);

        expect(payload.isMfaEnabled).toBe(false);
      } finally {
        await db()(TableName.Users).where({ id: seedData1.id }).update({ isMfaEnabled: false });
      }
    });

    test("a user's own MFA is still prompted when only the user, not the org, requires it", async () => {
      await setSsoMfaTrust(SsoMfaTrust.Signal);
      await db()(TableName.Organization).where({ id: rootOrgId }).update({ enforceMfa: false });
      await db()(TableName.Users).where({ id: seedData1.id }).update({ isMfaEnabled: true });
      try {
        const { payload } = await selectOrg(await signSsoSession(AuthMethod.OKTA_SAML, rootOrgId), rootOrgId);

        expect(payload.isMfaEnabled).toBe(true);
      } finally {
        await db()(TableName.Users).where({ id: seedData1.id }).update({ isMfaEnabled: false });
        await db()(TableName.Organization).where({ id: rootOrgId }).update({ enforceMfa: true });
      }
    });

    test("an unknown mode is rejected", async () => {
      const res = await updateSsoSettings({ ssoMfaTrust: "delegate" });

      expect(res.statusCode).toBe(422);
    });

    test("the setting can be turned off even on a plan without MFA enforcement", async () => {
      await setSsoMfaTrust(SsoMfaTrust.Signal);
      restoreLicense();
      try {
        const res = await updateSsoSettings({ ssoMfaTrust: SsoMfaTrust.None });

        expect(res.statusCode).toBe(200);
        expect(res.json().ssoSettings.ssoMfaTrust).toBe(SsoMfaTrust.None);
      } finally {
        restoreLicense = overrideLicenseFeatures({ enforceMfa: true });
      }
    });
  });

  // The MFA policy belongs to the root org, so one verified session must cover every switch between
  // that root and its sub-orgs; only a different root org may prompt again.
  describe("sub-organization switching", () => {
    const rootOrgId = seedData1.organization.id;
    const createdOrgIds: string[] = [];
    let subOrgA: string;
    let subOrgB: string;
    let otherRootOrgId: string;

    const makeOrgWithSeedUser = async (parentRootOrgId?: string) => {
      const [org] = await db()(TableName.Organization)
        .insert({
          name: `mfa-${crypto.randomUUID()}`,
          slug: `mfa-${crypto.randomUUID()}`,
          rootOrgId: parentRootOrgId ?? null,
          parentOrgId: parentRootOrgId ?? null,
          enforceMfa: true
        })
        .returning("*");
      createdOrgIds.push(org.id);
      await addUserMembership({ userId: seedData1.id, orgId: org.id, role: OrgMembershipRole.Member });
      return org.id as string;
    };

    const verifyMfa = async (mfaToken: string) => {
      const code = (smtp().getLastEmail()?.substitutions as Record<string, string>)?.code;
      expect(code).toBeDefined();
      const res = await testServer.inject({
        method: "POST",
        url: "/api/v2/auth/mfa/verify",
        headers: { authorization: `Bearer ${mfaToken}` },
        body: { mfaToken: code, mfaMethod: MfaMethod.EMAIL }
      });
      expect(res.statusCode).toBe(200);
      return res.json().token as string;
    };

    // Mirrors the web app: the verified token is scoped to the root org, so landing in the org that
    // was selected takes one more select-org call with it.
    const loginInto = async (orgId: string) => {
      const { accessToken } = await loginUser(seedData1.email, seedData1.password);
      smtp().clear();
      const { payload } = await selectOrg(accessToken, orgId);
      expect(payload.isMfaEnabled).toBe(true);
      const verifiedToken = await verifyMfa(payload.token);
      const { payload: scoped } = await selectOrg(verifiedToken, orgId);
      expect(scoped.isMfaEnabled).toBe(false);
      return scoped.token as string;
    };

    beforeAll(async () => {
      subOrgA = await makeOrgWithSeedUser(rootOrgId);
      subOrgB = await makeOrgWithSeedUser(rootOrgId);
      otherRootOrgId = await makeOrgWithSeedUser();
    });

    afterAll(async () => {
      await db()(TableName.Organization).whereIn("id", createdOrgIds).del();
    });

    test("parent then child does not prompt again", async () => {
      const token = await loginInto(rootOrgId);

      const { payload } = await selectOrg(token, subOrgA);

      expect(payload.isMfaEnabled).toBe(false);
      expect(decode(payload.token)).toMatchObject({ organizationId: rootOrgId, subOrganizationId: subOrgA });
    });

    test("child then parent does not prompt again", async () => {
      const token = await loginInto(subOrgA);
      expect(decode(token)).toMatchObject({ organizationId: rootOrgId, subOrganizationId: subOrgA });

      const { payload } = await selectOrg(token, rootOrgId);

      expect(payload.isMfaEnabled).toBe(false);
      expect(decode(payload.token)).toMatchObject({ organizationId: rootOrgId });
      expect(decode(payload.token)).not.toHaveProperty("subOrganizationId");
    });

    test("child then sibling child does not prompt again", async () => {
      const token = await loginInto(subOrgA);

      const { payload } = await selectOrg(token, subOrgB);

      expect(payload.isMfaEnabled).toBe(false);
      expect(decode(payload.token)).toMatchObject({ organizationId: rootOrgId, subOrganizationId: subOrgB });
    });

    test("a different root org still prompts", async () => {
      const token = await loginInto(subOrgA);

      const { payload } = await selectOrg(token, otherRootOrgId);

      expect(payload.isMfaEnabled).toBe(true);
      expect(payload.mfaMethod).toBe(MfaMethod.EMAIL);
    });
  });
  describe("allowed MFA methods", () => {
    const rootOrgId = seedData1.organization.id;
    const redirectUri = "https://app.example.com/callback";
    let client: { id: string; clientId: string };

    const setAllowedMfaMethods = (allowedMfaMethods: MfaMethod[] | null) =>
      db()(TableName.Organization)
        .where({ id: rootOrgId })
        .update({ allowedMfaMethods } as never);

    const getMfaMethods = (mfaToken: string) =>
      testServer.inject({
        method: "GET",
        url: "/api/v2/auth/mfa/methods",
        headers: { authorization: `Bearer ${mfaToken}` }
      });

    const startMfa = async () => {
      const { accessToken } = await loginUser(seedData1.email, seedData1.password);
      const { payload } = await selectOrg(accessToken, rootOrgId);
      expect(payload.isMfaEnabled).toBe(true);
      return payload as { token: string; mfaMethod: MfaMethod };
    };

    // An access token as verifyMfaToken would issue it, so consent can be checked against the proven method.
    const signMfaVerifiedSession = async (mfaMethod: MfaMethod) => {
      const [session] = await db()(TableName.AuthTokenSession)
        .insert({
          userId: seedData1.id,
          ip: "127.0.0.1",
          userAgent: "e2e-mfa-allowlist",
          accessVersion: 1,
          refreshVersion: 1,
          lastUsed: new Date()
        } as never)
        .returning("*");

      return jwt.sign(
        {
          authTokenType: AuthTokenType.ACCESS_TOKEN,
          authMethod: AuthMethod.EMAIL,
          userId: seedData1.id,
          tokenVersionId: session.id,
          accessVersion: 1,
          organizationId: rootOrgId,
          isMfaVerified: true,
          mfaMethod
        },
        process.env.AUTH_SECRET as string,
        { expiresIn: "1h" }
      );
    };

    const consent = (token: string) =>
      testServer.inject({
        method: "POST",
        url: "/api/v1/oauth/authorize/consent",
        headers: { authorization: `Bearer ${token}` },
        body: { client_id: client.clientId, redirect_uri: redirectUri }
      });

    beforeAll(async () => {
      const res = await testServer.inject({
        method: "POST",
        url: "/api/v1/oauth/clients",
        headers: { authorization: `Bearer ${jwtAuthToken}` },
        body: { name: `mfa-allowlist-${crypto.randomUUID()}`, redirectUris: [redirectUri] }
      });
      expect(res.statusCode).toBe(200);
      client = res.json().client;
    });

    afterAll(async () => {
      await setAllowedMfaMethods(null);
      await testServer.inject({
        method: "DELETE",
        url: `/api/v1/oauth/clients/${client.id}`,
        headers: { authorization: `Bearer ${jwtAuthToken}` }
      });
    });

    // The test stack has no SMTP, so email never counts as set up here and only setup is reachable.
    test("offers setup of the allowed methods other than email when none is set up", async () => {
      await setAllowedMfaMethods([MfaMethod.TOTP, MfaMethod.EMAIL]);

      const mfa = await startMfa();
      expect(mfa.mfaMethod).toBe(MfaMethod.TOTP);

      const res = await getMfaMethods(mfa.token);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        challengeMethod: MfaMethod.TOTP,
        usableMethods: [],
        enrollableMethods: [MfaMethod.TOTP],
        hasRecoveryCodes: false
      });
    });

    test("refuses a method the organization does not allow, naming the allowed ones", async () => {
      await setAllowedMfaMethods([MfaMethod.TOTP, MfaMethod.EMAIL]);
      const mfa = await startMfa();

      const res = await testServer.inject({
        method: "POST",
        url: "/api/v2/auth/mfa/verify",
        headers: { authorization: `Bearer ${mfa.token}` },
        body: { mfaToken: "000000", mfaMethod: MfaMethod.WEBAUTHN }
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/Use one of: totp, email/);
    });

    test("sends a user with nothing allowed set up to enrollment, without emailing a code", async () => {
      await setAllowedMfaMethods([MfaMethod.WEBAUTHN, MfaMethod.TOTP]);

      const mfa = await startMfa();
      expect(mfa.mfaMethod).toBe(MfaMethod.WEBAUTHN);
      expect(smtp().getLastEmail()).toBeUndefined();

      const res = await getMfaMethods(mfa.token);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        challengeMethod: MfaMethod.WEBAUTHN,
        usableMethods: [],
        enrollableMethods: [MfaMethod.WEBAUTHN, MfaMethod.TOTP],
        hasRecoveryCodes: false
      });
    });

    test("will not resend an email code when email is not allowed", async () => {
      await setAllowedMfaMethods([MfaMethod.WEBAUTHN, MfaMethod.TOTP]);
      const mfa = await startMfa();

      const res = await testServer.inject({
        method: "POST",
        url: "/api/v2/auth/mfa/send",
        headers: { authorization: `Bearer ${mfa.token}` },
        body: { email: seedData1.email }
      });

      expect(res.statusCode).toBe(400);
      expect(smtp().getLastEmail()).toBeUndefined();
    });

    test("an application can be authorized by a session that proved any allowed method", async () => {
      await setAllowedMfaMethods([MfaMethod.TOTP, MfaMethod.EMAIL]);

      const res = await consent(await signMfaVerifiedSession(MfaMethod.EMAIL));

      expect(res.statusCode).toBe(200);
    });

    test("a session that proved a method the org no longer allows cannot authorize an application", async () => {
      await setAllowedMfaMethods([MfaMethod.TOTP]);

      const res = await consent(await signMfaVerifiedSession(MfaMethod.EMAIL));

      expect(res.statusCode).toBe(401);
      expect(res.json().message).toMatch(/Multi-factor authentication is required/);
    });
  });
});
