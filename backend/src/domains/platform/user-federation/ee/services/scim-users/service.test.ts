import { OrgMembershipStatus } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { UserAliasType } from "@app/domains/platform/user-accounts/ce/module";
import { SsoProvider } from "@app/lib/types";

import { ScimEventType } from "../../models/scim-event";
import { buildScim, SCIM_ORG_ID, SCIM_SUB_ORG_ID } from "../../testing/build-scim";
import { SITE_URL } from "../../testing/build-user-federation-ee";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const SCIM_OFF_ORG_ID = "7d3e1f20-5b4a-4c6d-9e8f-0a1b2c3d4e5f";

const scimRefusal = (kind: new (...args: never[]) => Error, message: string, scimType?: string): unknown =>
  expect.objectContaining({
    constructor: kind,
    message,
    details: { scim: true, ...(scimType ? { scimType } : {}) }
  });

describe("ScimUserService.listUsers", () => {
  test("should list the org's members by the identifier their identity provider knows them by", async () => {
    // Setup
    const scim = buildScim();
    const { membership } = scim.seedMember({ email: "ada@example.com", externalId: "ada-idp" });
    scim.seedMember({ orgId: "other-org", email: "bob@example.com", externalId: "bob-idp" });

    // Action
    const list = await scim.scimUserService.listUsers({ orgId: SCIM_ORG_ID, startIndex: 1, limit: 20 });

    // Assert
    expect(list).toEqual({
      schemas: ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
      Resources: [
        {
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
          id: membership.id,
          userName: "ada-idp",
          displayName: "Ada Lovelace",
          name: { givenName: "Ada", middleName: null, familyName: "Lovelace" },
          emails: [{ primary: true, value: "ada@example.com", type: "work" }],
          active: true,
          meta: { resourceType: "User", created: membership.createdAt, lastModified: membership.updatedAt }
        }
      ],
      itemsPerPage: 1,
      startIndex: 1,
      totalResults: 1
    });
    expect(await scim.events()).toEqual([
      { eventType: ScimEventType.LIST_USERS, event: { numberOfUsers: 1, filter: undefined } }
    ]);
  });

  test("should fall back to the username for a member without an alias, and page with startIndex and count", async () => {
    // Setup
    const scim = buildScim();
    const members = [1, 2, 3].map((n) => scim.seedMember({ email: `user${n}@example.com` }).membership);
    const [, second] = [...members].sort((a, b) => a.id.localeCompare(b.id));

    // Action
    const page = await scim.scimUserService.listUsers({ orgId: SCIM_ORG_ID, startIndex: 2, limit: 1 });

    // Assert
    expect(page).toMatchObject({ totalResults: 3, itemsPerPage: 1, startIndex: 2 });
    expect(page.Resources).toMatchObject([{ id: second.id }]);
    expect(page.Resources[0].userName).toMatch(/@example\.com$/);
  });

  test("should show a member without a name with empty name parts", async () => {
    // Setup
    const scim = buildScim();
    scim.seedMember({ email: "ada@example.com", firstName: null, lastName: null });

    // Action
    const list = await scim.scimUserService.listUsers({ orgId: SCIM_ORG_ID, startIndex: 1, limit: 20 });

    // Assert
    expect(list.Resources).toMatchObject([{ displayName: " ", name: { givenName: "", familyName: "" } }]);
  });

  test("should filter members and record the filter, cut to 500 characters", async () => {
    // Setup
    const scim = buildScim();
    scim.seedMember({ email: "ada@example.com", externalId: "ada-idp" });
    scim.seedMember({ email: "bob@example.com", externalId: "bob-idp" });
    const filter = `userName eq "bob-idp"${" ".repeat(600)}`;

    // Action
    const list = await scim.scimUserService.listUsers({ orgId: SCIM_ORG_ID, startIndex: 1, limit: 20, filter });

    // Assert
    expect(list.Resources.map((user) => user.userName)).toEqual(["bob-idp"]);
    expect(await scim.events()).toEqual([
      { eventType: ScimEventType.LIST_USERS, event: { numberOfUsers: 1, filter: filter.slice(0, 500) } }
    ]);
  });

  test("should refuse a filter that does not parse as invalidFilter", async () => {
    // Setup
    const scim = buildScim();

    // Action
    const result = scim.scimUserService.listUsers({
      orgId: SCIM_ORG_ID,
      startIndex: 1,
      limit: 20,
      filter: 'userName eq "unterminated'
    });

    // Assert
    await expect(result).rejects.toEqual(
      scimRefusal(RuleViolationError, `The filter 'userName eq "unterminated' could not be parsed.`, "invalidFilter")
    );
    expect(await scim.events()).toEqual([]);
  });

  test("should refuse a sub-org or missing org as not found, and an org with SCIM off as disabled", async () => {
    // Setup
    const scim = buildScim();
    scim.organizationsService.setRoot(SCIM_ORG_ID, SCIM_ORG_ID).setRoot(SCIM_SUB_ORG_ID, SCIM_ORG_ID);
    scim.organizationsService.setRoot(SCIM_OFF_ORG_ID, SCIM_OFF_ORG_ID);
    scim.organizationsService.orgRows.set(SCIM_OFF_ORG_ID, { scimEnabled: false });

    // Action
    const subOrg = scim.scimUserService.listUsers({ orgId: SCIM_SUB_ORG_ID, startIndex: 1, limit: 20 });
    const missing = scim.scimUserService.listUsers({ orgId: "missing", startIndex: 1, limit: 20 });
    const disabled = scim.scimUserService.listUsers({ orgId: SCIM_OFF_ORG_ID, startIndex: 1, limit: 20 });

    // Assert
    await expect(subOrg).rejects.toEqual(scimRefusal(EntityNotFoundError, "Organization not found"));
    await expect(missing).rejects.toEqual(scimRefusal(EntityNotFoundError, "Organization not found"));
    await expect(disabled).rejects.toEqual(scimRefusal(PermissionDeniedError, "SCIM is disabled for the organization"));
  });
});

describe("ScimUserService.getUser", () => {
  test("should return the member and record the read", async () => {
    // Setup
    const scim = buildScim();
    const { membership } = scim.seedMember({ email: "ada@example.com", externalId: "ada-idp", isActive: false });

    // Action
    const user = await scim.scimUserService.getUser({ orgId: SCIM_ORG_ID, orgMembershipId: membership.id });

    // Assert
    expect(user).toMatchObject({ id: membership.id, userName: "ada-idp", active: false });
    expect(await scim.events()).toEqual([
      {
        eventType: ScimEventType.GET_USER,
        event: { username: "ada-idp", email: "ada@example.com", firstName: "Ada", lastName: "Lovelace", active: false }
      }
    ]);
  });

  test("should use the OIDC alias when the org signs in with OIDC", async () => {
    // Setup
    const scim = buildScim();
    scim.ssoMethodDirectory.setMethod(SCIM_ORG_ID, SsoProvider.Oidc);
    const { membership } = scim.seedMember({
      email: "ada@example.com",
      externalId: "ada-oidc",
      aliasType: UserAliasType.OIDC
    });

    // Action
    const user = await scim.scimUserService.getUser({ orgId: SCIM_ORG_ID, orgMembershipId: membership.id });

    // Assert
    expect(user.userName).toBe("ada-oidc");
  });

  test("should refuse an id that is not a member of the org, or not an id at all, as not found", async () => {
    // Setup
    const scim = buildScim();
    const { membership } = scim.seedMember({ orgId: "other-org", email: "bob@example.com" });

    // Action
    const otherOrg = scim.scimUserService.getUser({ orgId: SCIM_ORG_ID, orgMembershipId: membership.id });
    const notAnId = scim.scimUserService.getUser({ orgId: SCIM_ORG_ID, orgMembershipId: "not-a-uuid" });

    // Assert
    await expect(otherOrg).rejects.toEqual(scimRefusal(EntityNotFoundError, "User not found"));
    await expect(notAnId).rejects.toEqual(scimRefusal(EntityNotFoundError, "User not found"));
    expect(await scim.events()).toEqual([]);
  });
});

describe("ScimUserService.createUser", () => {
  const input = {
    orgId: SCIM_ORG_ID,
    externalId: "ada-idp",
    email: "Ada@Example.com",
    firstName: "Ada",
    lastName: "Lovelace",
    active: true
  };

  test("should provision a new account invited to the org, then record, sync seats and mail the invitation", async () => {
    // Setup
    const scim = buildScim();

    // Action
    const { user, signUp } = await scim.scimUserService.createUser(input);

    // Assert
    const membership = scim.directory.state.memberships.find((row) => row.id === user.id);
    expect(membership).toMatchObject({ orgId: SCIM_ORG_ID, status: OrgMembershipStatus.Invited, isActive: true });
    expect(user).toMatchObject({
      userName: "ada-idp",
      emails: [{ primary: true, value: "ada@example.com", type: "work" }],
      name: { givenName: "Ada", familyName: "Lovelace" },
      active: true
    });
    expect(signUp).toEqual({ username: "ada@example.com", email: "ada@example.com" });
    expect(scim.resolutions).toEqual([
      expect.objectContaining({
        ref: { aliasType: UserAliasType.SAML, externalId: "ada-idp", orgId: SCIM_ORG_ID },
        expectedAliasId: null,
        email: "ada@example.com",
        mailboxTrust: false,
        newUser: { authMethods: [] },
        newAlias: { orgId: SCIM_ORG_ID }
      })
    ]);
    expect(scim.admissions).toEqual([
      {
        orgId: SCIM_ORG_ID,
        users: [{ userId: membership!.userId, inviteEmail: "ada@example.com" }],
        status: OrgMembershipStatus.Invited,
        refuseInactive: false,
        isActive: true
      }
    ]);
    expect(await scim.events()).toEqual([
      {
        eventType: ScimEventType.CREATE_USER,
        event: { username: "ada-idp", email: "ada@example.com", firstName: "Ada", lastName: "Lovelace", active: true }
      }
    ]);
    expect(scim.seatSyncs).toEqual([SCIM_ORG_ID]);
    expect(scim.mailer.sent).toEqual([
      {
        template: SmtpTemplates.ScimUserProvisioned,
        subjectLine: "Infisical organization invitation",
        recipients: ["Ada@Example.com"],
        substitutions: {
          organizationName: "Acme",
          callback_url: `${SITE_URL}/api/v1/sso/redirect/organizations/acme`
        }
      }
    ]);
  });

  test("should keep the membership someone the identity provider already provisioned holds", async () => {
    // Setup
    const scim = buildScim();
    const { user: existing, membership } = scim.seedMember({
      email: "ada@example.com",
      externalId: "ada-idp",
      isActive: false
    });
    const alias = scim.directory.state.aliases.find((row) => row.userId === existing.id);

    // Action
    const { user, signUp } = await scim.scimUserService.createUser(input);

    // Assert
    expect(scim.resolutions[0].expectedAliasId).toBe(alias!.id);
    expect(user).toMatchObject({ id: membership.id, active: false });
    expect(signUp).toBeNull();
    expect(scim.mailer.sent).toEqual([]);
  });

  test("should not mail the invitation again to someone who is already an active member", async () => {
    // Setup
    const scim = buildScim();
    scim.seedMember({ email: "ada@example.com", externalId: "ada-idp", isActive: true });

    // Action
    const { user } = await scim.scimUserService.createUser(input);

    // Assert
    expect(user).toMatchObject({ active: true });
    expect(scim.mailer.sent).toEqual([]);
  });

  test("should read the membership it just provisioned from the primary", async () => {
    // Setup
    const scim = buildScim();
    scim.directory.reads.length = 0;

    // Action
    await scim.scimUserService.createUser(input);

    // Assert
    expect(scim.directory.reads).toEqual([{ method: "getMember", inTransaction: false, readFrom: ReadFrom.Primary }]);
  });

  test("should invite a person provisioned inactive deactivated, without mail", async () => {
    // Setup
    const scim = buildScim();

    // Action
    const { user } = await scim.scimUserService.createUser({ ...input, active: false });

    // Assert
    expect(scim.directory.state.memberships).toMatchObject([{ id: user.id, isActive: false }]);
    expect(user.active).toBe(false);
    expect((await scim.events())[0].event).toMatchObject({ active: false });
    expect(scim.mailer.sent).toEqual([]);
  });

  test("should refuse a request without an email, in the SCIM body", async () => {
    // Setup
    const scim = buildScim();

    // Action
    const result = scim.scimUserService.createUser({ ...input, email: undefined });

    // Assert
    await expect(result).rejects.toEqual(scimRefusal(RuleViolationError, "Invalid request. Missing email."));
  });

  test("should refuse an address without a domain with the validator's message", async () => {
    // Setup
    const scim = buildScim();

    // Action
    const result = scim.scimUserService.createUser({ ...input, email: "ada@" });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Missing email domain" }));
    expect(scim.resolutions).toEqual([]);
  });

  test("should refuse an org that has neither SAML nor OIDC configured", async () => {
    // Setup
    const scim = buildScim();
    scim.ssoMethodDirectory.activeMethods.delete(SCIM_ORG_ID);

    // Action
    const result = scim.scimUserService.createUser(input);

    // Assert
    await expect(result).rejects.toEqual(scimRefusal(RuleViolationError, "Neither SAML or OIDC SSO is configured"));
  });

  test("should refuse an org whose only SSO config is LDAP", async () => {
    // Setup
    const scim = buildScim();
    scim.ssoMethodDirectory.setMethod(SCIM_ORG_ID, SsoProvider.Ldap);

    // Action
    const result = scim.scimUserService.createUser(input);

    // Assert
    await expect(result).rejects.toEqual(scimRefusal(RuleViolationError, "Neither SAML or OIDC SSO is configured"));
  });

  test("should refuse an address on a domain the org has not verified", async () => {
    // Setup
    const scim = buildScim();

    // Action
    const result = scim.scimUserService.createUser({ ...input, email: "ada@elsewhere.com" });

    // Assert
    await expect(result).rejects.toEqual(
      scimRefusal(
        PermissionDeniedError,
        "The email you attempted to login in with is not a part of the accepted domains of the selected organization. Please consult with your organization admin for further assistance."
      )
    );
    expect(scim.resolutions).toEqual([]);
  });

  test("should refuse an org with SCIM off before provisioning anyone", async () => {
    // Setup
    const scim = buildScim();
    scim.organizationsService.orgRows.set(SCIM_ORG_ID, { scimEnabled: false });

    // Action
    const result = scim.scimUserService.createUser(input);

    // Assert
    await expect(result).rejects.toEqual(scimRefusal(PermissionDeniedError, "SCIM is disabled for the organization"));
    expect(scim.directory.state.users).toEqual([]);
  });

  test("should record nothing, sync no seats and mail no one when provisioning fails", async () => {
    // Setup
    const scim = buildScim();
    scim.failures.resolve = new StateConflictError({ message: "Another sign-in for this account completed" });

    // Action
    const result = scim.scimUserService.createUser(input);

    // Assert
    await expect(result).rejects.toBeInstanceOf(StateConflictError);
    expect(await scim.events()).toEqual([]);
    expect(scim.seatSyncs).toEqual([]);
    expect(scim.mailer.sent).toEqual([]);
  });
});
