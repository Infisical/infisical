import { PermissionDeniedError } from "@app/domains/lib/errors";
import { EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { FakeAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/testing/fake-audit-log-recorder-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { AuthMethod, AuthMode } from "@app/lib/auth/actor-types";

import { AuditedSignInRefusal, TSignInAudit } from "../services/helpers/sign-in-audit";
import { TOrgSelectionService } from "../services/org-selection/service";
import { TPasswordSignInService } from "../services/password-sign-in/service";
import { registerSignInRouter, TSignInRouterDeps } from "./sign-in-router";

vi.mock("@app/server/lib/cookie", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/server/lib/cookie")>()),
  addAuthOriginDomainCookie: vi.fn()
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

type THandler = (req: unknown, res: unknown) => Promise<unknown>;

const audit = (orgId: string, type: EventType.ORG_ADMIN_BYPASS_SSO | EventType.SELECT_ORGANIZATION): TSignInAudit =>
  ({
    orgId,
    principal: userPrincipal(),
    actor: { type: "user", metadata: { userId: "user-1", email: "ada@example.com", username: "ada" } },
    event: { type, metadata: {} },
    ipAddress: "10.0.0.1",
    userAgent: "Mozilla/5.0"
  }) as TSignInAudit;

const arrange = async (selectOrganization: TOrgSelectionService["selectOrganization"]) => {
  const routes = new Map<string, THandler>();
  const server = {
    route: ({ method, url, handler }: { method: string; url: string; handler: THandler }) =>
      routes.set(`${method} ${url}`, handler)
  } as unknown as FastifyZodProvider;
  const auditLogRecorderService = new FakeAuditLogRecorderService();
  await registerSignInRouter(server, {
    passwordSignInService: {} as TPasswordSignInService,
    orgSelectionService: { selectOrganization },
    auditLogRecorderService,
    actorContextService: {
      forPrincipal: async ({ principal, orgId }) => actorContext({ principal, org: actorOrg({ id: orgId }) }),
      system: async () => {
        throw new Error("not a platform audit");
      }
    },
    signInTelemetry: { identifyUser: vi.fn(), recordPasswordLogin: vi.fn() },
    githubOrgSync: { syncUserGroups: vi.fn() },
    secureCookies: false
  } as TSignInRouterDeps);
  const res = { setCookie: vi.fn(), cookie: vi.fn() };
  const req = {
    auth: { authMode: AuthMode.JWT, userId: "user-1", authMethod: AuthMethod.EMAIL, token: {} },
    body: { organizationId: "org-1" },
    headers: { "user-agent": "Mozilla/5.0" },
    cookies: {},
    realIp: "10.0.0.1"
  };
  return { selectOrganizationRoute: () => routes.get("POST /select-organization")!(req, res), auditLogRecorderService };
};

describe("registerSignInRouter POST /select-organization", () => {
  test("should record the selection's audits in order on the org each names", async () => {
    // Setup
    const { selectOrganizationRoute, auditLogRecorderService } = await arrange(async () => ({
      isMfaEnabled: false,
      access: "access",
      refresh: "refresh",
      tokenVersionId: "session-1",
      user: { id: "user-1", username: "ada" } as never,
      audits: [audit("org-1", EventType.ORG_ADMIN_BYPASS_SSO), audit("org-1", EventType.SELECT_ORGANIZATION)]
    }));

    // Action
    const response = await selectOrganizationRoute();

    // Assert
    expect(response).toEqual({ token: "access", isMfaEnabled: false });
    expect(auditLogRecorderService.recorded.map(({ orgId, input }) => [orgId, input.event.type])).toEqual([
      ["org-1", EventType.ORG_ADMIN_BYPASS_SSO],
      ["org-1", EventType.SELECT_ORGANIZATION]
    ]);
    expect(auditLogRecorderService.recorded[0].input).toMatchObject({
      ipAddress: "10.0.0.1",
      userAgent: "Mozilla/5.0",
      userAgentType: "web"
    });
  });

  test("should record a refusal's audit before answering with the refusal", async () => {
    // Setup
    const refusal = new AuditedSignInRefusal({ message: "Refused" }, [audit("org-1", EventType.SELECT_ORGANIZATION)]);
    const { selectOrganizationRoute, auditLogRecorderService } = await arrange(async () => {
      throw refusal;
    });

    // Action
    const error = await selectOrganizationRoute().catch((caught: unknown) => caught);

    // Assert
    expect(error).toBe(refusal);
    expect(auditLogRecorderService.recorded).toHaveLength(1);
  });

  test("should record nothing for a refusal that carries no audit", async () => {
    // Setup
    const { selectOrganizationRoute, auditLogRecorderService } = await arrange(async () => {
      throw new PermissionDeniedError({ message: "Refused" });
    });

    // Action
    const error = await selectOrganizationRoute().catch((caught: unknown) => caught);

    // Assert
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect(auditLogRecorderService.recorded).toHaveLength(0);
  });
});
