import { randomUUID } from "node:crypto";

import { createMongoAbility, MongoAbility } from "@casl/ability";

import { OrgMembershipStatus } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { OrgPermissionActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import { AuthTokenType } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { ScimEvent, ScimEventType } from "../../models/scim-event";
import { ScimToken } from "../../models/scim-token";
import { AUTH_SECRET, buildUserFederationEe, SITE_URL } from "../../testing/build-user-federation-ee";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

const ORG_ID = "org-id";
const OTHER_ORG_ID = "other-org-id";
const DAY_MS = 86400 * 1000;

const actor = {
  principal: { type: "user", id: "actor-id" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
} as unknown as TActorContext;

const setup = ({ plan = { scim: true } }: { plan?: Record<string, boolean> } = {}) => {
  const federation = buildUserFederationEe();
  federation.licenseService.setPlan(ORG_ID, plan);
  return federation;
};

const ability = (actions: OrgPermissionActions[]) =>
  createMongoAbility<MongoAbility>([{ action: actions, subject: OrgPermissionSubjects.Scim }]);

// A token created `ageDays` ago that lives `ttlDays`.
const seedToken = (
  federation: ReturnType<typeof setup>,
  { orgId = ORG_ID, ttlDays = 0, ageDays = 0, description = "okta" } = {}
) =>
  federation.scimTokenStore.insert(
    ScimToken.create({ orgId, description, ttlDays }, new Date(Date.now() - ageDays * DAY_MS))
  );

describe("ScimService.createToken", () => {
  test("stores the token and returns a SCIM JWT signed over its id", async () => {
    // Setup
    const federation = setup();

    // Action
    const { scimToken } = await federation.scimService.createToken({
      actor,
      orgId: ORG_ID,
      description: "okta",
      ttlDays: 30
    });

    // Assert
    const payload = crypto.jwt().verify(scimToken, AUTH_SECRET) as { scimTokenId: string; authTokenType: string };
    expect(payload.authTokenType).toBe(AuthTokenType.SCIM_TOKEN);
    const stored = await federation.scimTokenStore.findById(payload.scimTokenId);
    expect(stored?.toJSON()).toMatchObject({ orgId: ORG_ID, description: "okta", ttlDays: 30 });
  });

  test("refuses an org whose plan has no SCIM", async () => {
    // Setup
    const federation = setup({ plan: { scim: false } });

    // Action
    const result = federation.scimService.createToken({ actor, orgId: ORG_ID, description: "", ttlDays: 0 });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to create a SCIM token due to plan restriction. Upgrade plan to create a SCIM token."
      })
    );
    expect(await federation.scimTokenStore.listByOrgId(ORG_ID)).toEqual([]);
  });

  test("refuses an actor who cannot create SCIM tokens", async () => {
    // Setup
    const federation = setup();
    federation.setAbility(ability([OrgPermissionActions.Read]));

    // Action
    const result = federation.scimService.createToken({ actor, orgId: ORG_ID, description: "", ttlDays: 0 });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  describe("tokens per org cap", () => {
    const SUB_ORG_ID = "sub-org-id";

    test("refuses a token past the cap counted across the org and its sub-orgs", async () => {
      // Setup
      const federation = setup();
      federation.licenseService.setPlan(ORG_ID, { scim: true, platformScimTokensPerOrgLimit: 2 });
      federation.scimTokenStore.placeOrg(SUB_ORG_ID, ORG_ID);
      await seedToken(federation);
      await seedToken(federation, { orgId: SUB_ORG_ID });

      // Action
      const result = federation.scimService.createToken({ actor, orgId: ORG_ID, description: "", ttlDays: 0 });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "ResourceLimitExceeded",
        message:
          "Your organization and its sub-organizations already have the maximum of 2 SCIM tokens. Delete SCIM tokens you no longer use before creating another."
      });
      expect(await federation.scimTokenStore.listByOrgId(ORG_ID)).toHaveLength(1);
    });

    test("allows a token up to the cap and ignores other orgs' tokens", async () => {
      // Setup
      const federation = setup();
      federation.licenseService.setPlan(ORG_ID, { scim: true, platformScimTokensPerOrgLimit: 2 });
      await seedToken(federation);
      await seedToken(federation, { orgId: OTHER_ORG_ID });

      // Action
      await federation.scimService.createToken({ actor, orgId: ORG_ID, description: "", ttlDays: 0 });

      // Assert
      expect(await federation.scimTokenStore.listByOrgId(ORG_ID)).toHaveLength(2);
    });

    test("skips the count when the plan has no cap", async () => {
      // Setup
      const federation = setup();
      const count = vi.spyOn(federation.scimTokenStore, "countInOrgTree");

      // Action
      await federation.scimService.createToken({ actor, orgId: ORG_ID, description: "", ttlDays: 0 });

      // Assert
      expect(count).not.toHaveBeenCalled();
    });
  });
});

describe("ScimService.listTokens", () => {
  test("lists only the org's tokens", async () => {
    // Setup
    const federation = setup();
    const token = await seedToken(federation);
    await seedToken(federation, { orgId: OTHER_ORG_ID });

    // Action
    const tokens = await federation.scimService.listTokens({ actor, orgId: ORG_ID });

    // Assert
    expect(tokens.map(({ id }) => id)).toEqual([token.id]);
  });

  test("refuses an actor who cannot read SCIM settings", async () => {
    // Setup
    const federation = setup();
    federation.setAbility(ability([]));

    // Action
    const result = federation.scimService.listTokens({ actor, orgId: ORG_ID });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("ScimService.deleteToken", () => {
  test("deletes the org's token and returns it", async () => {
    // Setup
    const federation = setup();
    const token = await seedToken(federation);

    // Action
    const deleted = await federation.scimService.deleteToken({ actor, scimTokenId: token.id });

    // Assert
    expect(deleted).toMatchObject({ id: token.id, orgId: ORG_ID });
    expect(await federation.scimTokenStore.findById(token.id)).toBeNull();
  });

  test.each([
    [
      "another org's token",
      async (federation: ReturnType<typeof setup>) => (await seedToken(federation, { orgId: OTHER_ORG_ID })).id
    ],
    ["an id that is not a UUID", async () => "not-a-uuid"],
    ["a token that does not exist", async () => randomUUID()]
  ])("answers not found for %s", async (_case, tokenId) => {
    // Setup
    const federation = setup();
    const scimTokenId = await tokenId(federation);

    // Action
    const result = federation.scimService.deleteToken({ actor, scimTokenId });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `SCIM token with ID '${scimTokenId}' not found` })
    );
  });

  test("refuses an actor who cannot delete SCIM tokens", async () => {
    // Setup
    const federation = setup();
    const token = await seedToken(federation);
    federation.setAbility(ability([OrgPermissionActions.Read]));

    // Action
    const result = federation.scimService.deleteToken({ actor, scimTokenId: token.id });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(await federation.scimTokenStore.findById(token.id)).not.toBeNull();
  });
});

describe("ScimService.listEvents", () => {
  const seedEvent = (federation: ReturnType<typeof setup>, orgId = ORG_ID) =>
    federation.scimEventStore.insert(
      ScimEvent.create({ orgId, eventType: ScimEventType.CREATE_USER, event: { userName: "jane" } })
    );

  test("lists the events of the actor's org only", async () => {
    // Setup
    const federation = setup();
    const first = await seedEvent(federation);
    const second = await seedEvent(federation);
    await seedEvent(federation, OTHER_ORG_ID);

    // Action
    const events = await federation.scimService.listEvents({ actor });

    // Assert
    expect(events.map(({ id }) => id).sort()).toEqual([first.id, second.id].sort());
    expect(events[0]).toMatchObject({ orgId: ORG_ID, eventType: ScimEventType.CREATE_USER });
  });

  test("pages the events", async () => {
    // Setup
    const federation = setup();
    await seedEvent(federation);
    await seedEvent(federation);

    // Action
    const events = await federation.scimService.listEvents({ actor, since: "1h", limit: 1, offset: 1 });

    // Assert
    expect(events).toHaveLength(1);
  });

  test("refuses a since that is not a duration", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.scimService.listEvents({ actor, since: "yesterday" });

    // Assert
    await expect(result).rejects.toThrow(RuleViolationError);
  });

  test("refuses an org whose plan has no SCIM", async () => {
    // Setup
    const federation = setup({ plan: { scim: false } });

    // Action
    const result = federation.scimService.listEvents({ actor });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to get SCIM events due to plan restriction. Upgrade plan to get SCIM events."
    );
  });

  test("refuses an actor who cannot read SCIM settings", async () => {
    // Setup
    const federation = setup();
    federation.setAbility(ability([]));

    // Action
    const result = federation.scimService.listEvents({ actor });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("ScimService.notifyExpiringTokens", () => {
  const arrangeOrg = async (federation: ReturnType<typeof setup>, orgId = ORG_ID) => {
    federation.organizationsService.orgNames.push({ id: orgId, name: "Acme", rootOrgId: null });
    await federation.addOrgAdmin(orgId, { email: "admin@acme.com" });
  };

  test("mails the org's admins about a token expiring within a week, once", async () => {
    // Setup
    const federation = setup();
    await arrangeOrg(federation);
    const token = await seedToken(federation, { ttlDays: 30, ageDays: 25 });
    await seedToken(federation, { ttlDays: 30, ageDays: 1 });
    await seedToken(federation, { ttlDays: 0, ageDays: 100 });

    // Action
    const processed = await federation.scimService.notifyExpiringTokens();
    const processedAgain = await federation.scimService.notifyExpiringTokens();

    // Assert
    expect(processed).toBe(1);
    expect(processedAgain).toBe(0);
    expect(federation.mailer.sent).toEqual([
      {
        recipients: ["admin@acme.com"],
        subjectLine: "SCIM Token Expiry Notice",
        template: SmtpTemplates.ScimTokenExpired,
        substitutions: {
          tokenDescription: "okta",
          orgName: "Acme",
          url: `${SITE_URL}/organizations/${ORG_ID}/settings?selectedTab=provisioning-settings`,
          createdOn: token.createdAt,
          expiringOn: token.expiresAt
        }
      }
    ]);
  });

  test("mails only admins whose membership is not an invitation, with an email, who are not ghosts", async () => {
    // Setup
    const federation = setup();
    await arrangeOrg(federation);
    await federation.addOrgAdmin(ORG_ID, { email: "invited@acme.com" }, OrgMembershipStatus.Invited);
    await federation.addOrgAdmin(ORG_ID, { email: "unset@acme.com" }, null);
    await federation.addOrgAdmin(ORG_ID, { email: "ghost@acme.com", isGhost: true });
    await federation.addOrgAdmin(ORG_ID, { email: null });
    await federation.addOrgAdmin(OTHER_ORG_ID, { email: "other@acme.com" });
    await seedToken(federation, { ttlDays: 30, ageDays: 25 });

    // Action
    await federation.scimService.notifyExpiringTokens();

    // Assert
    expect(federation.mailer.sent.map(({ recipients }) => recipients)).toEqual([["admin@acme.com"]]);
  });

  test("leaves a token of an org with no admin to mail unnotified and uncounted, until one joins", async () => {
    // Setup
    const federation = setup();
    federation.organizationsService.orgNames.push({ id: ORG_ID, name: "Acme", rootOrgId: null });
    await seedToken(federation, { ttlDays: 30, ageDays: 25 });

    // Action
    const processed = await federation.scimService.notifyExpiringTokens();
    await federation.addOrgAdmin(ORG_ID, { email: "admin@acme.com" });
    const processedOnceAdmined = await federation.scimService.notifyExpiringTokens();

    // Assert
    expect(processed).toBe(0);
    expect(processedOnceAdmined).toBe(1);
    expect(federation.mailer.sent.map(({ recipients }) => recipients)).toEqual([["admin@acme.com"]]);
  });

  test("leaves a token whose mail failed for the next run", async () => {
    // Setup
    const federation = setup();
    await arrangeOrg(federation);
    await seedToken(federation, { ttlDays: 30, ageDays: 25 });
    federation.mailer.failWith = new Error("SMTP down");

    // Action
    const processed = await federation.scimService.notifyExpiringTokens();
    federation.mailer.failWith = null;
    await federation.scimService.notifyExpiringTokens();

    // Assert
    expect(processed).toBe(1);
    expect(federation.mailer.sent).toHaveLength(1);
  });

  test("notifies every expiring token across pages", async () => {
    // Setup
    const federation = setup();
    await arrangeOrg(federation);
    await Promise.all(Array.from({ length: 501 }, () => seedToken(federation, { ttlDays: 30, ageDays: 25 })));

    // Action
    const processed = await federation.scimService.notifyExpiringTokens();

    // Assert
    expect(processed).toBe(501);
    expect(federation.mailer.sent).toHaveLength(501);
  });

  test("reaches a token past a full page of tokens of orgs with no admin to mail", async () => {
    // Setup
    const federation = setup();
    await arrangeOrg(federation);
    await Promise.all(
      Array.from({ length: 500 }, () => seedToken(federation, { orgId: OTHER_ORG_ID, ttlDays: 30, ageDays: 25 }))
    );
    await seedToken(federation, { ttlDays: 30, ageDays: 25, description: "ours" });

    // Action
    const processed = await federation.scimService.notifyExpiringTokens();

    // Assert
    expect(processed).toBe(1);
    expect(
      federation.mailer.sent.map(
        ({ substitutions }) => (substitutions as { tokenDescription: string }).tokenDescription
      )
    ).toEqual(["ours"]);
  });
});

describe("ScimService.checkToken", () => {
  test("answers a live token with its org", async () => {
    // Setup
    const federation = setup();
    const token = await seedToken(federation, { ttlDays: 30, ageDays: 1 });

    // Action
    const check = await federation.scimService.checkToken(token.id);

    // Assert
    expect(check).toEqual({ status: "valid", scimTokenId: token.id, orgId: ORG_ID });
  });

  test("answers a token past its ttl as expired, and one without a ttl as valid however old", async () => {
    // Setup
    const federation = setup();
    const expired = await seedToken(federation, { ttlDays: 30, ageDays: 31 });
    const forever = await seedToken(federation, { ttlDays: 0, ageDays: 1000 });

    // Action
    const expiredCheck = await federation.scimService.checkToken(expired.id);
    const foreverCheck = await federation.scimService.checkToken(forever.id);

    // Assert
    expect(expiredCheck).toEqual({ status: "expired" });
    expect(foreverCheck.status).toBe("valid");
  });

  test("answers a deleted or never issued token as unknown", async () => {
    // Setup
    const federation = setup();

    // Action
    const check = await federation.scimService.checkToken(randomUUID());

    // Assert
    expect(check).toEqual({ status: "unknown" });
  });
});

describe("ScimService.recordEvent", () => {
  test("keeps the event for the org's admins", async () => {
    // Setup
    const federation = setup();

    // Action
    await federation.scimService.recordEvent({
      orgId: ORG_ID,
      eventType: ScimEventType.DELETE_USER,
      event: { email: "ada@example.com" }
    });

    // Assert
    expect(await federation.scimService.listEvents({ actor })).toMatchObject([
      { orgId: ORG_ID, eventType: ScimEventType.DELETE_USER, event: { email: "ada@example.com" } }
    ]);
  });
});

describe("ScimService.within", () => {
  test("records the event on the caller's transaction, rolled back with it", async () => {
    // Setup
    const federation = setup();

    // Action
    const result = federation.transactionRunner.run(async ({ tx }) => {
      await federation.scimService.within(tx).recordEvent({
        orgId: ORG_ID,
        eventType: ScimEventType.UPDATE_USER,
        event: { email: "ada@example.com" }
      });
      throw new Error("caller failed");
    });

    // Assert
    await expect(result).rejects.toThrow("caller failed");
    expect(await federation.scimService.listEvents({ actor })).toEqual([]);
  });

  test("records the event once the caller's transaction commits", async () => {
    // Setup
    const federation = setup();

    // Action
    await federation.transactionRunner.run(async ({ tx }) =>
      federation.scimService.within(tx).recordEvent({
        orgId: ORG_ID,
        eventType: ScimEventType.REPLACE_USER,
        event: { email: "ada@example.com" }
      })
    );

    // Assert
    expect(await federation.scimService.listEvents({ actor })).toMatchObject([
      { eventType: ScimEventType.REPLACE_USER }
    ]);
  });
});
