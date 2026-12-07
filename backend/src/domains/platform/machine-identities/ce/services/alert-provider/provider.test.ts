import { describe, expect, test } from "vitest";

import { AccessScope, IdentityAuthMethod } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import {
  ALERT_HISTORY_RETENTION_DAYS,
  AlertPermissionAction,
  MAX_DEDUP_WINDOW_HOURS,
  TAlertContext
} from "@app/domains/platform/alerting/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { Identity } from "../../models/identity";
import {
  IDENTITY_AUTH_METHOD_CHANGED_EVENT,
  IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
  IdentityAuthMethodChange,
  IdentityAuthMethodChangePayloadSchema
} from "../../models/identity-events";
import { TExpiringClientSecret, TExpiringCredentialScan, TExpiringTokenAuthToken } from "../dependencies";
import { buildIdentityAuthMethodChangedEvent } from "../helpers/identity-auth-method-event";
import {
  IDENTITY_AUTHENTICATION_EXPIRY_EVENT,
  IdentityCredentialAlertProvider,
  TIdentityCredentialTarget
} from "./provider";

const SITE_URL = "https://app.infisical.com";
const CHANGED_AT = "2026-09-10T10:00:00.000Z";

const futureDate = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

const sampleSecret = (overrides: Partial<TExpiringClientSecret> = {}): TExpiringClientSecret => ({
  id: "sec-1",
  description: "ci-secret",
  clientSecretPrefix: "abc123",
  identityId: "ident-1",
  identityName: "ci-runner",
  expiresAt: futureDate(5),
  ...overrides
});

const sampleToken = (overrides: Partial<TExpiringTokenAuthToken> = {}): TExpiringTokenAuthToken => ({
  id: "tok-1",
  name: "release-token",
  identityId: "ident-1",
  identityName: "ci-runner",
  expiresAt: futureDate(5),
  ...overrides
});

const alertContext = (overrides: Partial<TAlertContext> = {}): TAlertContext => ({
  id: "alert-1",
  name: "ua-expiry",
  orgId: "org-1",
  resourceType: IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
  resourceId: null,
  eventType: IDENTITY_AUTHENTICATION_EXPIRY_EVENT,
  condition: { alertBefore: "30d" },
  ...overrides
});

const changeContext = () =>
  alertContext({ resourceId: "ident-1", eventType: IDENTITY_AUTH_METHOD_CHANGED_EVENT, condition: null });

const changeTarget = (overrides: Partial<TIdentityCredentialTarget> = {}): TIdentityCredentialTarget =>
  ({
    kind: "auth-method-change",
    identityId: "ident-1",
    identityName: "ci-runner",
    authMethod: IdentityAuthMethod.TOKEN_AUTH,
    change: IdentityAuthMethodChange.Updated,
    actorLabel: "Infisical",
    changedAt: new Date(CHANGED_AT),
    ...overrides
  }) as TIdentityCredentialTarget;

const expiringSecret = (overrides: Partial<TExpiringClientSecret> = {}): TIdentityCredentialTarget => ({
  kind: "expiring-credential",
  credentialType: "ua-client-secret",
  ...sampleSecret(overrides)
});

const expiringToken = (overrides: Partial<TExpiringTokenAuthToken> = {}): TIdentityCredentialTarget => ({
  kind: "expiring-credential",
  credentialType: "token-auth-token",
  ...sampleToken(overrides)
});

const build = (opts?: {
  secrets?: TExpiringClientSecret[];
  tokens?: TExpiringTokenAuthToken[];
  abilityRules?: { action: string; subject: string; conditions?: Record<string, unknown> }[];
  inOrg?: boolean;
  inProject?: boolean;
  // Who has a row of their own in the alert's org and project; everyone when left out.
  orgMembers?: string[];
  projectMembers?: string[];
  // The org that owns the bound identity: differs from the alert's org for a root-org identity added to a sub-org.
  ownerOrgId?: string;
  // Null for an org-level identity, a project id for an identity created in a project.
  ownerProjectId?: string | null;
  projectType?: string | null;
  identities?: { id: string; name: string }[];
  user?: { email: string | null; username: string };
}) => {
  const scans: { secrets: TExpiringCredentialScan[]; tokens: TExpiringCredentialScan[] } = { secrets: [], tokens: [] };
  const permission = () =>
    Permission.fromRules({ rules: (opts?.abilityRules ?? [{ action: "read", subject: "identity" }]) as never });
  const provider = new IdentityCredentialAlertProvider({
    credentialAlertStore: {
      findExpiringClientSecrets: async (scan) => {
        scans.secrets.push(scan);
        return opts?.secrets ?? [];
      },
      findExpiringTokenAuthTokens: async (scan) => {
        scans.tokens.push(scan);
        return opts?.tokens ?? [];
      },
      listIdentityNames: async ({ identityIds, orgId }) =>
        orgId === "org-1"
          ? (opts?.identities ?? [{ id: "ident-1", name: "ci-runner" }]).filter((identity) =>
              identityIds.includes(identity.id)
            )
          : []
    },
    identityDirectory: {
      findOrgMemberIdentity: async ({ identityId }) =>
        (opts?.inOrg ?? true)
          ? {
              identity: {
                ...Identity.create({ name: "ci-runner", orgId: opts?.ownerOrgId ?? "org-1" }).toJSON(),
                id: identityId,
                projectId: opts?.ownerProjectId ?? null
              },
              authMethods: []
            }
          : null
    },
    membershipService: {
      hasDirectMembershipInProject: async () => opts?.inProject ?? true,
      listDirectIdentityIds: async (scope, filter) => {
        const members = scope.scope === AccessScope.Project ? opts?.projectMembers : opts?.orgMembers;
        return new Set((filter?.identityIds ?? []).filter((id) => !members || members.includes(id)));
      }
    },
    projectsService: {
      findIncludingDeleted: async () => (opts?.projectType ? ({ type: opts.projectType } as never) : null)
    },
    userService: { findUser: async () => (opts?.user ? (opts.user as never) : null) },
    orgPermissionService: { getOrgPermission: async () => permission() as never },
    projectPermissionService: { getProjectPermission: async () => permission() as never },
    config: { siteUrl: SITE_URL }
  });
  return { provider, scans };
};

const actor = {
  principal: { type: "user", id: "u1", authMethod: null },
  org: { id: "org-1" }
} as never;

const conditionSchema = (provider: IdentityCredentialAlertProvider, key: string) =>
  provider.events.find((event) => event.key === key)!.conditionSchema;

const changePayload = (overrides: Record<string, unknown> = {}) => ({
  targetIds: ["ident-1"],
  authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
  change: IdentityAuthMethodChange.Added,
  actorType: ActorType.USER,
  actorId: "u1",
  changedAt: CHANGED_AT,
  ...overrides
});

const findChangeTargets = (provider: IdentityCredentialAlertProvider, payload: Record<string, unknown>) =>
  provider.findEventTargets({
    orgId: "org-1",
    resourceId: "ident-1",
    eventType: IDENTITY_AUTH_METHOD_CHANGED_EVENT,
    condition: null,
    targetIds: ["ident-1"],
    payload
  });

const scheduledInput = (overrides: Record<string, unknown> = {}) => ({
  orgId: "org-1",
  resourceId: null,
  eventType: IDENTITY_AUTHENTICATION_EXPIRY_EVENT,
  condition: { alertBefore: "30d" },
  asOf: new Date("2026-07-24T00:00:00.000Z"),
  ...overrides
});

const fieldOf = (item: { fields?: { label: string; value: string }[] }, label: string) =>
  item.fields?.find((field) => field.label === label)?.value;

describe("IdentityCredentialAlertProvider.events", () => {
  test("should accept an expiry lead time of 1d to 90d and nothing else", () => {
    // Setup
    const schema = conditionSchema(build().provider, IDENTITY_AUTHENTICATION_EXPIRY_EVENT);

    // Action
    const accepted = ["1d", "30d", "90d"].map((alertBefore) => schema.safeParse({ alertBefore }).success);
    const refused = ["0d", "91d", "3650d", "2w", "3m", "1y", "30", "nope"].map(
      (alertBefore) => schema.safeParse({ alertBefore }).success
    );

    // Assert
    expect(accepted).toEqual([true, true, true]);
    expect(refused.every((success) => !success)).toBe(true);
    expect(schema.safeParse({}).success).toBe(false);
  });

  test("should take the auth method change as an event with no condition", () => {
    // Setup
    const { provider } = build();

    // Action
    const event = provider.events.find((candidate) => candidate.key === IDENTITY_AUTH_METHOD_CHANGED_EVENT);

    // Assert
    expect(event?.triggerType).toBe("event");
    expect([null, undefined, {}].map((condition) => event?.conditionSchema.safeParse(condition).success)).toEqual([
      true,
      true,
      true
    ]);
  });

  // The auth method services emit through this helper and the provider parses at delivery, so this is the one place
  // the two are checked against each other.
  test("should parse the payload the auth method change event carries", () => {
    // Setup
    const identity = Identity.create({ name: "ci-runner", orgId: "org-1" });

    // Action
    const events = [
      buildIdentityAuthMethodChangedEvent({
        identity,
        orgId: "org-1",
        authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
        change: IdentityAuthMethodChange.CredentialAdded,
        actorType: ActorType.USER,
        actorId: "u1",
        credential: { id: "cs-1", name: null }
      }),
      buildIdentityAuthMethodChangedEvent({
        identity,
        orgId: "org-1",
        authMethod: IdentityAuthMethod.TOKEN_AUTH,
        change: IdentityAuthMethodChange.Removed,
        actorType: ActorType.PLATFORM
      })
    ];

    // Assert
    events.forEach((event) => {
      expect(IdentityAuthMethodChangePayloadSchema.safeParse(event.data).success).toBe(true);
      expect(event.data.targetIds).toEqual([identity.id]);
    });
  });
});

describe("IdentityCredentialAlertProvider.findEventTargets", () => {
  test("should rehydrate the identity and the change from the event payload", async () => {
    // Setup
    const { provider } = build({ user: { email: "alice@example.com", username: "alice" } });

    // Action
    const [target] = await findChangeTargets(provider, changePayload());

    // Assert
    expect(target).toMatchObject({
      kind: "auth-method-change",
      identityName: "ci-runner",
      authMethod: IdentityAuthMethod.UNIVERSAL_AUTH,
      change: IdentityAuthMethodChange.Added,
      actorLabel: "alice@example.com (user)",
      changedAt: new Date(CHANGED_AT)
    });
    expect(provider.targetId(target)).toBe("auth-method-change:ident-1:universal-auth:added");
  });

  test("should drop an identity deleted between the emit and the delivery", async () => {
    // Setup
    const { provider } = build({ identities: [] });

    // Action
    const targets = await findChangeTargets(provider, changePayload());

    // Assert
    expect(targets).toEqual([]);
  });

  test("should name a machine identity actor and fall back to the actor type", async () => {
    // Setup
    const { provider } = build({
      identities: [
        { id: "ident-1", name: "ci-runner" },
        { id: "ident-admin", name: "terraform" }
      ]
    });

    // Action
    const [byIdentity] = await findChangeTargets(
      provider,
      changePayload({ actorType: ActorType.IDENTITY, actorId: "ident-admin" })
    );
    const [byPlatform] = await findChangeTargets(
      provider,
      changePayload({ actorType: ActorType.PLATFORM, actorId: undefined })
    );

    // Assert
    expect(byIdentity).toMatchObject({ actorLabel: "terraform (machine identity)" });
    expect(byPlatform).toMatchObject({ actorLabel: "Infisical" });
  });

  test("should name a user actor by username when the user has no email", async () => {
    // Setup
    const { provider } = build({ user: { email: null, username: "alice" } });

    // Action
    const [target] = await findChangeTargets(provider, changePayload());

    // Assert
    expect(target).toMatchObject({ actorLabel: "alice (user)" });
  });

  // A drifted emit site must fail the event with a clear error, not send a notification with blank fields.
  test("should refuse a payload the event contract does not describe", async () => {
    // Setup
    const { provider } = build();

    // Action
    const result = findChangeTargets(provider, { targetIds: ["ident-1"], authMethod: "carrier-pigeon" });

    // Assert
    await expect(result).rejects.toThrow(/authMethod/);
  });

  test("should carry a credential through the target, its id and the payload fields", async () => {
    // Setup
    const { provider } = build({ user: { email: "alice@example.com", username: "alice" } });

    // Action
    const [target] = await findChangeTargets(
      provider,
      changePayload({
        change: IdentityAuthMethodChange.CredentialAdded,
        credentialId: "sec-9",
        credentialName: "github-actions"
      })
    );
    const payload = provider.buildPayload(changeContext(), [target], `${SITE_URL}/x`);

    // Assert
    expect(target).toMatchObject({ credentialId: "sec-9", credentialName: "github-actions" });
    // Two secrets added to the same method must not collapse into one PagerDuty incident.
    expect(provider.targetId(target)).toBe("auth-method-change:ident-1:universal-auth:credential-added:sec-9");
    expect(payload.summary).toBe(
      "Universal Auth client secret 'github-actions' was added to machine identity 'ci-runner'"
    );
    expect(fieldOf(payload.items[0], "Change")).toBe("Credential Added");
    expect(fieldOf(payload.items[0], "Credential")).toBe("github-actions");
  });
});

describe("IdentityCredentialAlertProvider.findScheduledTargets", () => {
  test("should scan with the lead time as a Postgres interval and tag the credential type", async () => {
    // Setup
    const { provider, scans } = build({ secrets: [sampleSecret()] });
    const input = scheduledInput({ resourceId: "ident-1" });

    // Action
    const targets = await provider.findScheduledTargets(input);

    // Assert
    expect(scans.secrets[0]).toEqual({
      orgId: "org-1",
      projectId: undefined,
      identityId: "ident-1",
      alertBeforeInterval: "30 days",
      leadInterval: "1 day",
      asOf: input.asOf
    });
    expect(targets.map((target) => provider.targetId(target))).toEqual(["ua-client-secret:sec-1"]);
  });

  test("should scope the scan to the alert's project so it cannot leak org-wide credentials", async () => {
    // Setup
    const { provider, scans } = build();

    // Action
    await provider.findScheduledTargets(scheduledInput({ projectId: "proj-1" }));

    // Assert
    expect(scans.secrets[0].projectId).toBe("proj-1");
  });

  test("should scan Token Auth tokens with the same window and scope as client secrets", async () => {
    // Setup
    const { provider, scans } = build({ tokens: [sampleToken()] });

    // Action
    const targets = await provider.findScheduledTargets(
      scheduledInput({ projectId: "proj-1", resourceId: "ident-1", condition: { alertBefore: "14d" } })
    );

    // Assert
    expect(scans.tokens[0]).toEqual(scans.secrets[0]);
    expect(scans.tokens[0]).toMatchObject({
      alertBeforeInterval: "14 days",
      projectId: "proj-1",
      identityId: "ident-1"
    });
    expect(targets.map((target) => provider.targetId(target))).toEqual(["token-auth-token:tok-1"]);
  });

  test("should leave out credentials of an identity with no row of its own in the org", async () => {
    // Setup
    const { provider } = build({
      secrets: [sampleSecret({ id: "sec-member" }), sampleSecret({ id: "sec-outsider", identityId: "ident-2" })],
      tokens: [sampleToken({ identityId: "ident-2" })],
      orgMembers: ["ident-1"]
    });

    // Action
    const targets = await provider.findScheduledTargets(scheduledInput());

    // Assert
    expect(targets.map((target) => provider.targetId(target))).toEqual(["ua-client-secret:sec-member"]);
  });

  test("should leave out an org member's credentials in a project alert when it is not in the project", async () => {
    // Setup
    const { provider } = build({
      secrets: [sampleSecret({ id: "sec-in" }), sampleSecret({ id: "sec-out", identityId: "ident-2" })],
      projectMembers: ["ident-1"]
    });

    // Action
    const targets = await provider.findScheduledTargets(scheduledInput({ projectId: "proj-1" }));

    // Assert
    expect(targets.map((target) => provider.targetId(target))).toEqual(["ua-client-secret:sec-in"]);
  });

  test("should merge client secrets and tokens, soonest expiry first", async () => {
    // Setup
    const { provider } = build({
      secrets: [sampleSecret({ id: "sec-late", expiresAt: futureDate(20) })],
      tokens: [
        sampleToken({ id: "tok-soon", expiresAt: futureDate(2) }),
        sampleToken({ id: "tok-mid", expiresAt: futureDate(10) })
      ]
    });

    // Action
    const targets = await provider.findScheduledTargets(scheduledInput({ asOf: new Date() }));

    // Assert
    expect(targets.map((target) => provider.targetId(target))).toEqual([
      "token-auth-token:tok-soon",
      "token-auth-token:tok-mid",
      "ua-client-secret:sec-late"
    ]);
  });
});

describe("IdentityCredentialAlertProvider.buildPayload", () => {
  test("should name the method, the change and who made it for an auth method change", () => {
    // Setup
    const { provider } = build();
    const target = changeTarget({
      authMethod: IdentityAuthMethod.AWS_AUTH,
      change: IdentityAuthMethodChange.Removed,
      actorLabel: "alice@example.com (user)"
    });

    // Action
    const payload = provider.buildPayload(changeContext(), [target], `${SITE_URL}/x`);

    // Assert
    expect(payload).toMatchObject({
      eventKey: IDENTITY_AUTH_METHOD_CHANGED_EVENT,
      webhookType: "com.infisical.identity.authentication.auth-method-changed",
      severity: "warning",
      summary: "AWS Auth was removed from machine identity 'ci-runner'"
    });
    expect(payload.alert).not.toHaveProperty("condition");
    const [item] = payload.items;
    expect(item.id).toBe("auth-method-change:ident-1:aws-auth:removed");
    expect(item.title).toBe("ci-runner");
    expect(fieldOf(item, "Auth Method")).toBe("AWS Auth");
    expect(fieldOf(item, "Change")).toBe("Removed");
    expect(fieldOf(item, "Changed By")).toBe("alice@example.com (user)");
    expect(fieldOf(item, "Changed At")).toContain("2026");
  });

  test("should read a token revocation as a Token Auth credential change", () => {
    // Setup
    const { provider } = build();
    const revoked = changeTarget({
      change: IdentityAuthMethodChange.CredentialRevoked,
      credentialId: "tok-1",
      credentialName: "deploy"
    });

    // Action
    const payload = provider.buildPayload(changeContext(), [revoked], `${SITE_URL}/x`);
    const methodOnly = provider.buildPayload(changeContext(), [changeTarget()], `${SITE_URL}/x`);

    // Assert
    expect(payload.summary).toBe("Token Auth token 'deploy' was revoked from machine identity 'ci-runner'");
    expect(fieldOf(methodOnly.items[0], "Credential")).toBeUndefined();
  });

  test("should give expiring credentials neutral items and a severity from the soonest expiry", async () => {
    // Setup
    const { provider } = build();
    const expiresAt = futureDate(3);
    const viewUrl = await provider.buildViewUrl(alertContext());

    // Action
    const payload = provider.buildPayload(alertContext(), [expiringSecret({ expiresAt })], viewUrl);

    // Assert
    expect(payload).toMatchObject({ eventKey: IDENTITY_AUTHENTICATION_EXPIRY_EVENT, severity: "critical" });
    expect(payload.alert.viewUrl).toBe(viewUrl);
    const [item] = payload.items;
    expect(item.title).toBe("ci-runner");
    expect(fieldOf(item, "Days Until Expiry")).toBeUndefined();
    expect(fieldOf(item, "Secret Name")).toBe("ci-secret");
    expect(fieldOf(item, "Secret Type")).toBe("Universal Auth Client Secret");
    expect(fieldOf(item, "Expires")).toContain(String(expiresAt.getUTCFullYear()));
    expect(fieldOf(item, "Expires")).toContain("UTC");
  });

  test("should name a Token Auth token by its name and fall back to its id", async () => {
    // Setup
    const { provider } = build();
    const viewUrl = await provider.buildViewUrl(alertContext());

    // Action
    const payload = provider.buildPayload(
      alertContext(),
      [
        expiringToken({ expiresAt: futureDate(10) }),
        expiringToken({ id: "tok-2", name: null, expiresAt: futureDate(10) })
      ],
      viewUrl
    );

    // Assert
    expect(payload.severity).toBe("error");
    expect(payload.summary).toBe("2 machine identity authentication(s) expiring within 30 days");
    expect(fieldOf(payload.items[0], "Secret Name")).toBe("release-token");
    expect(fieldOf(payload.items[0], "Secret Type")).toBe("Token Auth Access Token");
    expect(payload.items[1].id).toBe("token-auth-token:tok-2");
    expect(fieldOf(payload.items[1], "Secret Name")).toBe("tok-2");
  });
});

describe("IdentityCredentialAlertProvider.buildViewUrl", () => {
  test("should link an org-scoped alert to the org identities tab, or to its bound identity", async () => {
    // Setup
    const { provider } = build();

    // Action
    const unbound = await provider.buildViewUrl(alertContext());
    const bound = await provider.buildViewUrl(alertContext({ resourceId: "ident-1" }));

    // Assert
    expect(unbound).toBe(`${SITE_URL}/organizations/org-1/access-management?selectedTab=identities`);
    expect(bound).toBe(`${SITE_URL}/organizations/org-1/identities/ident-1`);
  });

  test("should deep-link a project-scoped alert into the project", async () => {
    // Setup
    const secretsProject = build({ projectType: "secret-manager" }).provider;
    const kmsProject = build({ projectType: "kms" }).provider;

    // Action
    const bound = await secretsProject.buildViewUrl(alertContext({ projectId: "proj-1", resourceId: "ident-1" }));
    const unbound = await kmsProject.buildViewUrl(alertContext({ projectId: "proj-1" }));

    // Assert
    expect(bound).toBe(`${SITE_URL}/organizations/org-1/projects/secret-management/proj-1/identities/ident-1`);
    expect(unbound).toBe(
      `${SITE_URL}/organizations/org-1/projects/kms/proj-1/access-management?selectedTab=identities`
    );
  });

  test("should fall back to the org view when the project cannot be found", async () => {
    // Setup
    const { provider } = build({ projectType: null });

    // Action
    const url = await provider.buildViewUrl(alertContext({ projectId: "proj-gone", resourceId: "ident-1" }));

    // Assert
    expect(url).toBe(`${SITE_URL}/organizations/org-1/identities/ident-1`);
  });
});

describe("IdentityCredentialAlertProvider.dedupWindowHours", () => {
  test("should span the lead time plus the scan lead with a 24h floor", () => {
    // Setup
    const { provider } = build();

    // Action
    const windows = ["30d", "1d", "bad", "91d"].map((alertBefore) => provider.dedupWindowHours({ alertBefore }));

    // Assert
    expect(windows).toEqual([744, 48, 24, 24]);
  });

  test("should never outrun history retention, so it cannot read rows the prune deleted", () => {
    // Setup
    const { provider } = build();

    // Action
    const window = provider.dedupWindowHours({ alertBefore: "90d" });

    // Assert
    expect(window).toBe(MAX_DEDUP_WINDOW_HOURS);
    expect(MAX_DEDUP_WINDOW_HOURS).toBeLessThan(ALERT_HISTORY_RETENTION_DAYS * 24);
  });
});

describe("IdentityCredentialAlertProvider.assertPermission", () => {
  test("should allow read but refuse create when only read is granted in the org", async () => {
    // Setup
    const { provider } = build({ abilityRules: [{ action: "read", subject: "identity" }] });

    // Action
    const read = provider.assertPermission({ action: AlertPermissionAction.Read, orgId: "org-1", actor });
    const create = provider.assertPermission({ action: AlertPermissionAction.Create, orgId: "org-1", actor });

    // Assert
    await expect(read).resolves.toBeUndefined();
    await expect(create).rejects.toThrow();
  });

  test("should check the project identity permission for a project-scoped alert", async () => {
    // Setup
    const { provider } = build({ abilityRules: [{ action: "read", subject: "identity" }] });
    const input = { orgId: "org-1", projectId: "proj-1", actor };

    // Action
    const read = provider.assertPermission({ ...input, action: AlertPermissionAction.Read });
    const edit = provider.assertPermission({ ...input, action: AlertPermissionAction.Edit });

    // Assert
    await expect(read).resolves.toBeUndefined();
    await expect(edit).rejects.toThrow();
  });

  // A custom role scoped to one identity matches only when the check names the identity.
  test("should pass the identity to a resource-bound project alert's check", async () => {
    // Setup
    const { provider } = build({
      abilityRules: [
        { action: "edit", subject: "identity", conditions: { identityId: "ident-1" } },
        { action: "read", subject: "identity", conditions: { identityId: "ident-1" } }
      ]
    });
    const input = { action: AlertPermissionAction.Edit, orgId: "org-1", projectId: "proj-1", actor };

    // Action
    const own = provider.assertPermission({ ...input, resourceId: "ident-1" });
    const other = provider.assertPermission({ ...input, resourceId: "ident-2" });

    // Assert
    await expect(own).resolves.toBeUndefined();
    await expect(other).rejects.toThrow();
  });

  // A filter-based alert sends data for every matching identity, so a grant on one identity is not enough.
  test("should refuse a filter-based project alert to an actor with only a conditional identity grant", async () => {
    // Setup
    const { provider } = build({
      abilityRules: [{ action: "edit", subject: "identity", conditions: { identityId: "ident-1" } }]
    });

    // Action
    const result = provider.assertPermission({
      action: AlertPermissionAction.Edit,
      orgId: "org-1",
      projectId: "proj-1",
      actor
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Project-wide identity permission is required to manage an alert that is not bound to a specific identity"
    );
  });

  test("should allow a filter-based project alert with project-wide identity edit and read", async () => {
    // Setup
    const { provider } = build({
      abilityRules: [
        { action: "edit", subject: "identity" },
        { action: "read", subject: "identity" }
      ]
    });

    // Action
    const result = provider.assertPermission({
      action: AlertPermissionAction.Edit,
      orgId: "org-1",
      projectId: "proj-1",
      actor
    });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  // The alert sends identity credential metadata, which needs identity read; an edit-only role must not set one up.
  test("should refuse create and edit to an actor with identity edit but no read", async () => {
    // Setup
    const editOnly = build({ abilityRules: [{ action: "edit", subject: "identity" }] }).provider;
    const boundEditOnly = build({
      abilityRules: [{ action: "edit", subject: "identity", conditions: { identityId: "ident-1" } }]
    }).provider;

    // Action
    const results = [
      editOnly.assertPermission({ action: AlertPermissionAction.Create, orgId: "org-1", actor }),
      editOnly.assertPermission({ action: AlertPermissionAction.Edit, orgId: "org-1", actor }),
      editOnly.assertPermission({ action: AlertPermissionAction.Edit, orgId: "org-1", projectId: "proj-1", actor }),
      boundEditOnly.assertPermission({
        action: AlertPermissionAction.Edit,
        orgId: "org-1",
        projectId: "proj-1",
        resourceId: "ident-1",
        actor
      })
    ];

    // Assert
    await Promise.all(results.map((result) => expect(result).rejects.toThrow()));
  });

  test("should allow delete with identity edit alone, since delete sends no data", async () => {
    // Setup
    const { provider } = build({ abilityRules: [{ action: "edit", subject: "identity" }] });

    // Action
    const inOrg = provider.assertPermission({ action: AlertPermissionAction.Delete, orgId: "org-1", actor });
    const inProject = provider.assertPermission({
      action: AlertPermissionAction.Delete,
      orgId: "org-1",
      projectId: "proj-1",
      actor
    });

    // Assert
    await expect(inOrg).resolves.toBeUndefined();
    await expect(inProject).resolves.toBeUndefined();
  });
});

describe("IdentityCredentialAlertProvider.assertResourceInScope", () => {
  test("should check nothing for a filter-based alert", async () => {
    // Setup
    const { provider } = build({ inOrg: false });

    // Action
    const result = provider.assertResourceInScope({ orgId: "org-1" });

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should allow an identity in the org and refuse one outside it as not found", async () => {
    // Setup
    const inOrg = build({ inOrg: true }).provider;
    const outside = build({ inOrg: false }).provider;

    // Action
    const allowed = inOrg.assertResourceInScope({ orgId: "org-1", resourceId: "ident-1" });
    const refused = outside.assertResourceInScope({ orgId: "org-1", resourceId: "foreign" });

    // Assert
    await expect(allowed).resolves.toBeUndefined();
    await expect(refused).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "Identity 'foreign' was not found in this organization"
    });
  });

  // A root-org identity added to a sub-org is a member there, but the sub-org cannot see or change its auth methods,
  // and auth method events carry the owning org, so the alert would never match and would leak credential metadata.
  test("should refuse a parent org's identity on a sub-org's alert, in the org or a project", async () => {
    // Setup
    const { provider } = build({ inOrg: true, inProject: true, ownerOrgId: "root-org" });

    // Action
    const inOrg = provider.assertResourceInScope({ orgId: "sub-org", resourceId: "ident-1" });
    const inProject = provider.assertResourceInScope({ orgId: "sub-org", projectId: "proj-1", resourceId: "ident-1" });

    // Assert
    await expect(inOrg).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(inOrg).rejects.toThrow(/belongs to the parent organization/);
    await expect(inProject).rejects.toThrow(/belongs to the parent organization/);
  });

  test("should refuse an identity that is not a member of the alert's project", async () => {
    // Setup
    const { provider } = build({ inOrg: true, inProject: false });

    // Action
    const result = provider.assertResourceInScope({ orgId: "org-1", projectId: "proj-1", resourceId: "ident-1" });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "Identity 'ident-1' is not a member of this project"
    });
  });

  // A project-owned identity keeps its project's permission boundary, which an org-scoped alert never checks.
  test("should allow a project-owned identity only on its own project's alert", async () => {
    // Setup
    const { provider } = build({ inOrg: true, inProject: true, ownerProjectId: "proj-1" });

    // Action
    const orgScoped = provider.assertResourceInScope({ orgId: "org-1", resourceId: "ident-1" });
    const otherProject = provider.assertResourceInScope({ orgId: "org-1", projectId: "proj-2", resourceId: "ident-1" });
    const ownProject = provider.assertResourceInScope({ orgId: "org-1", projectId: "proj-1", resourceId: "ident-1" });

    // Assert
    await expect(orgScoped).rejects.toThrow(/belongs to a project/);
    await expect(otherProject).rejects.toThrow(/belongs to a project/);
    await expect(ownProject).resolves.toBeUndefined();
  });
});

describe("IdentityCredentialAlertProvider.getResourceNames", () => {
  test("should name only identities of the caller's org", async () => {
    // Setup
    const { provider } = build();

    // Action
    const own = await provider.getResourceNames({ orgId: "org-1", resourceIds: ["ident-1"] });
    const foreign = await provider.getResourceNames({ orgId: "org-2", resourceIds: ["ident-1"] });

    // Assert
    expect(own.get("ident-1")).toBe("ci-runner");
    expect(foreign.size).toBe(0);
  });
});

describe("IdentityCredentialAlertProvider", () => {
  // This product's alert form saved descriptions that were never sent, so sending them would be a surprise.
  test("should never send the alert's description and accept project admins as recipients", () => {
    // Setup
    const { provider } = build();

    // Action
    const { resourceType, sendsAlertDescription, recipientPolicy } = provider as typeof provider & {
      sendsAlertDescription?: boolean;
    };

    // Assert
    expect(resourceType).toBe("identity.authentication");
    expect(sendsAlertDescription).toBeFalsy();
    expect(recipientPolicy.allowProjectAdmins).toBe(true);
  });
});
