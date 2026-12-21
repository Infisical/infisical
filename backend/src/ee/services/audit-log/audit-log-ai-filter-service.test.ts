import { describe, expect, test, vi } from "vitest";

import { ProjectType } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeAiService } from "@app/domains/platform/ai/ce/testing/fake-ai-service";
import {
  OrgPermissionAuditLogsActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import { ProjectPermissionAuditLogsActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { TAuditLogAiFilterAnswer } from "./audit-log-ai-filter-fns";
import { auditLogAiFilterServiceFactory } from "./audit-log-ai-filter-service";
import { EventType } from "./audit-log-types";

const IDENTITY_ID = "6f1c3a52-7d0e-4c55-9a39-0d6c1f0f8b11";
const actor = { org: { id: "org-1", name: "Acme" } } as never;

const sarah = (id: string, lastName: string) => ({
  user: { id, email: `${id}@acme.com`, username: `${id}@acme.com`, firstName: "Sarah", lastName }
});

const createHarness = ({
  answer,
  canReadMembers = true,
  projectType = ProjectType.SecretManager,
  users = [] as ReturnType<typeof sarah>[],
  listIdentities = vi.fn(async () => ({ docs: [] as { identity: { id: string; name: string } }[] })),
  environments = [{ slug: "prod", name: "Production" }]
}: {
  answer: Partial<TAuditLogAiFilterAnswer>;
  canReadMembers?: boolean;
  projectType?: ProjectType;
  users?: ReturnType<typeof sarah>[];
  listIdentities?: ReturnType<typeof vi.fn>;
  environments?: { slug: string; name: string }[];
}) =>
  auditLogAiFilterServiceFactory({
    aiService: new FakeAiService().answerStructuredOutput(async () => ({
      eventType: [],
      refinesCurrentSearch: false,
      ...answer
    })),
    orgPermissionService: {
      getOrgPermission: vi.fn(async () =>
        Permission.fromRules({
          rules: [
            { action: OrgPermissionAuditLogsActions.Read, subject: OrgPermissionSubjects.AuditLogs },
            ...(canReadMembers
              ? [{ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member }]
              : [])
          ]
        })
      )
    } as never,
    projectPermissionService: {
      getProjectPermission: vi.fn(async () =>
        Object.assign(
          Permission.fromRules({
            rules: [{ action: ProjectPermissionAuditLogsActions.Read, subject: ProjectPermissionSub.AuditLogs }]
          }),
          { project: { type: projectType, name: "Backend" } }
        )
      )
    } as never,
    projectEnvDAL: { find: vi.fn(async () => environments) } as never,
    membershipUserDAL: { findUsers: vi.fn(async () => ({ data: users, totalCount: users.length })) } as never,
    identityOrgMembershipService: { listMemberships: listIdentities, getMembership: vi.fn() } as never,
    identityProjectMembershipService: { listMemberships: listIdentities, getMembership: vi.fn() } as never
  });

const ask = (harness: ReturnType<typeof createHarness>, projectId?: string) =>
  harness.generateFilter({ prompt: "question", projectId, timezone: "UTC", currentFilters: [] }, actor);

describe("auditLogAiFilterService", () => {
  test("matches a machine identity when the question names no actor type", async () => {
    const listIdentities = vi.fn(async () => ({ docs: [{ identity: { id: IDENTITY_ID, name: "ci-bot" } }] }));
    const result = await ask(createHarness({ answer: { actor: "ci-bot" }, listIdentities }));

    expect(result.filter).toMatchObject({ actorType: ActorType.IDENTITY, actor: IDENTITY_ID });
    expect(result.actorName).toBe("ci-bot");
  });

  test("doesn't name machine identities the requester can't read", async () => {
    const listIdentities = vi.fn(async () => {
      throw new PermissionDeniedError({ message: "denied" });
    });
    const result = await ask(
      createHarness({ answer: { actorType: ActorType.IDENTITY, actor: "ci-bot" }, listIdentities }),
      "project-1"
    );

    expect(result.filter.actor).toBeNull();
    expect(result.actorName).toBeNull();
  });

  test("finds a user by full name, and picks no one when a first name matches more than one", async () => {
    const users = [sarah("sjones", "Jones"), sarah("slee", "Lee")];

    const byFullName = await ask(createHarness({ answer: { actorType: ActorType.USER, actor: "sarah lee" }, users }));
    expect(byFullName.filter.actor).toBe("slee");

    const byFirstName = await ask(createHarness({ answer: { actorType: ActorType.USER, actor: "Sarah" }, users }));
    expect(byFirstName.filter.actor).toBeNull();
  });

  test("doesn't search for users without permission to read members", async () => {
    const result = await ask(
      createHarness({ answer: { actorType: ActorType.USER, actor: "Sarah" }, canReadMembers: false })
    );

    expect(result.filter.actor).toBeNull();
  });

  test("maps an environment name to its slug in a Secrets Management project", async () => {
    const result = await ask(
      createHarness({ answer: { eventType: [EventType.GET_SECRETS], environment: "Production" } }),
      "project-1"
    );

    expect(result.filter.environment).toBe("prod");
  });

  test("prefers an exact environment slug, and sets no environment when a display name matches more than one", async () => {
    const answer = { eventType: [EventType.GET_SECRETS], environment: "prod" };
    const renamedDev = [
      { slug: "dev", name: "prod" },
      { slug: "prod", name: "Production" }
    ];
    expect((await ask(createHarness({ answer, environments: renamedDev }), "project-1")).filter.environment).toBe(
      "prod"
    );

    const sharedName = [
      { slug: "eu", name: "Staging" },
      { slug: "us", name: "Staging" }
    ];
    const byName = await ask(
      createHarness({ answer: { ...answer, environment: "staging" }, environments: sharedName }),
      "project-1"
    );
    expect(byName.filter.environment).toBeNull();
  });

  test("keeps a certificate at the organization level, and drops it in a project", async () => {
    const answer = { certificate: "api.example.com" };

    expect((await ask(createHarness({ answer }))).filter.certificate).toBe("api.example.com");
    expect((await ask(createHarness({ answer }), "project-1")).filter.certificate).toBeNull();
  });

  test("refuses other project types", async () => {
    await expect(ask(createHarness({ answer: {}, projectType: ProjectType.PAM }), "project-1")).rejects.toThrow(
      "Secrets Management projects"
    );
  });
});
