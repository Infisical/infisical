import { describe, expect, test, vi } from "vitest";

import { ProjectType } from "@app/db/schemas";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeAiService } from "@app/domains/platform/ai/ce/testing/fake-ai-service";
import { EventType } from "@app/domains/platform/audit-log/ce/module";
import {
  OrgPermissionAuditLogsActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import { ProjectPermissionAuditLogsActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import type { TAuditLogAiFilterIdentityMatch, TAuditLogAiFilterUserMatch } from "../dependencies";
import type { TAuditLogAiFilterAnswer } from "./filter-prompt";
import { AuditLogAiFilterService } from "./service";

const IDENTITY_ID = "6f1c3a52-7d0e-4c55-9a39-0d6c1f0f8b11";
const USER_ID = "0b6d6a1e-2a43-4d0a-9d0f-6a3c2f1e5b77";
const actor = { org: { id: "org-1", name: "Acme" } } as never;

const sarah = (id: string, lastName: string): TAuditLogAiFilterUserMatch => ({
  id,
  email: `${id}@acme.com`,
  username: `${id}@acme.com`,
  firstName: "Sarah",
  lastName
});

const arrange = ({
  answer,
  canReadMembers = true,
  projectType = ProjectType.SecretManager,
  users = [],
  listIdentities = vi.fn(async () => ({ docs: [] as TAuditLogAiFilterIdentityMatch[] })),
  environments = [{ id: "env-1", slug: "prod", name: "Production" }]
}: {
  answer: Partial<TAuditLogAiFilterAnswer>;
  canReadMembers?: boolean;
  projectType?: ProjectType;
  users?: TAuditLogAiFilterUserMatch[];
  listIdentities?: ReturnType<typeof vi.fn>;
  environments?: { id: string; slug: string; name: string }[];
}) => {
  const orgUserSearch = {
    searchUserMembers: vi.fn(async () => users),
    findUserMember: vi.fn(async ({ userId }: { userId: string }) => users.find(({ id }) => id === userId) ?? null)
  };
  const findLiveEnvironments = vi.fn(async (projectIds: string[]) => new Map([[projectIds[0], environments]]));
  const aiService = new FakeAiService().answerStructuredOutput(async () => ({
    eventType: [],
    refinesCurrentSearch: false,
    ...answer
  }));
  const service = new AuditLogAiFilterService({
    aiService,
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
    projectEnvironments: { findLiveEnvironments },
    orgUserSearch,
    orgIdentitySearch: { listMemberships: listIdentities, getMembership: vi.fn() } as never,
    projectIdentitySearch: { listMemberships: listIdentities, getMembership: vi.fn() } as never
  });
  return { service, aiService, orgUserSearch, findLiveEnvironments };
};

const ask = ({ service }: ReturnType<typeof arrange>, projectId?: string) =>
  service.generateFilter({ actor, prompt: "question", projectId, timezone: "UTC", currentFilters: [] });

describe("AuditLogAiFilterService.generateFilter", () => {
  test("should match a machine identity when the question names no actor type", async () => {
    // Setup
    const listIdentities = vi.fn(async () => ({ docs: [{ identity: { id: IDENTITY_ID, name: "ci-bot" } }] }));

    // Action
    const result = await ask(arrange({ answer: { actor: "ci-bot" }, listIdentities }));

    // Assert
    expect(result.filter).toMatchObject({ actorType: ActorType.IDENTITY, actor: IDENTITY_ID });
    expect(result.actorName).toBe("ci-bot");
  });

  test("should not name machine identities the requester can't read", async () => {
    // Setup
    const listIdentities = vi.fn(async () => {
      throw new PermissionDeniedError({ message: "denied" });
    });

    // Action
    const result = await ask(
      arrange({ answer: { actorType: ActorType.IDENTITY, actor: "ci-bot" }, listIdentities }),
      "project-1"
    );

    // Assert
    expect(result.filter.actor).toBeNull();
    expect(result.actorName).toBeNull();
  });

  test("should find a user by full name, and pick no one when a first name matches more than one", async () => {
    // Setup
    const users = [sarah("sjones", "Jones"), sarah("slee", "Lee")];

    // Action
    const byFullName = await ask(arrange({ answer: { actorType: ActorType.USER, actor: "sarah lee" }, users }));
    const byFirstName = await ask(arrange({ answer: { actorType: ActorType.USER, actor: "Sarah" }, users }));

    // Assert
    expect(byFullName.filter.actor).toBe("slee");
    expect(byFirstName.filter.actor).toBeNull();
  });

  test("should search the whole organization's members, up to 20 of them", async () => {
    // Setup
    const harness = arrange({ answer: { actorType: ActorType.USER, actor: "Sarah" } });

    // Action
    await ask(harness, "project-1");

    // Assert
    expect(harness.orgUserSearch.searchUserMembers).toHaveBeenCalledWith({
      orgId: "org-1",
      search: "Sarah",
      limit: 20
    });
  });

  test("should look a user up by ID when the question gives one", async () => {
    // Setup
    const harness = arrange({ answer: { actor: USER_ID }, users: [sarah(USER_ID, "Lee")] });

    // Action
    const result = await ask(harness);

    // Assert
    expect(harness.orgUserSearch.searchUserMembers).not.toHaveBeenCalled();
    expect(result.filter).toMatchObject({ actorType: ActorType.USER, actor: USER_ID });
    expect(result.actorName).toBe(`${USER_ID}@acme.com`);
  });

  test("should not search for users without permission to read members", async () => {
    // Setup
    const harness = arrange({ answer: { actorType: ActorType.USER, actor: "Sarah" }, canReadMembers: false });

    // Action
    const result = await ask(harness);

    // Assert
    expect(result.filter.actor).toBeNull();
    expect(harness.orgUserSearch.searchUserMembers).not.toHaveBeenCalled();
  });

  test("should map an environment name to its slug in a Secrets Management project", async () => {
    // Setup
    const harness = arrange({ answer: { eventType: [EventType.GET_SECRETS], environment: "Production" } });

    // Action
    const result = await ask(harness, "project-1");

    // Assert
    expect(result.filter.environment).toBe("prod");
    expect(harness.findLiveEnvironments).toHaveBeenCalledWith(["project-1"]);
  });

  test("should give the model each environment's slug and name only", async () => {
    // Setup
    const harness = arrange({ answer: {} });

    // Action
    await ask(harness, "project-1");

    // Assert
    const [{ prompt }] = harness.aiService.structuredOutputCalls;
    expect(prompt).toContain('"slug":"prod"');
    expect(prompt).not.toContain("env-1");
  });

  test("should prefer an exact environment slug, and set no environment when a display name matches more than one", async () => {
    // Setup
    const answer = { eventType: [EventType.GET_SECRETS], environment: "prod" };
    const renamedDev = [
      { id: "env-1", slug: "dev", name: "prod" },
      { id: "env-2", slug: "prod", name: "Production" }
    ];
    const sharedName = [
      { id: "env-1", slug: "eu", name: "Staging" },
      { id: "env-2", slug: "us", name: "Staging" }
    ];

    // Action
    const bySlug = await ask(arrange({ answer, environments: renamedDev }), "project-1");
    const byName = await ask(
      arrange({ answer: { ...answer, environment: "staging" }, environments: sharedName }),
      "project-1"
    );

    // Assert
    expect(bySlug.filter.environment).toBe("prod");
    expect(byName.filter.environment).toBeNull();
  });

  test("should keep a certificate at the organization level, and drop it in a project", async () => {
    // Setup
    const answer = { certificate: "api.example.com" };

    // Action
    const atOrg = await ask(arrange({ answer }));
    const inProject = await ask(arrange({ answer }), "project-1");

    // Assert
    expect(atOrg.filter.certificate).toBe("api.example.com");
    expect(inProject.filter.certificate).toBeNull();
  });

  test("should refuse other project types before reading environments", async () => {
    // Setup
    const harness = arrange({ answer: {}, projectType: ProjectType.PAM });

    // Action
    const asked = ask(harness, "project-1");

    // Assert
    await expect(asked).rejects.toBeInstanceOf(RuleViolationError);
    await expect(asked).rejects.toThrow(
      "Asking in plain English is available for Secrets Management projects and organization audit logs."
    );
    expect(harness.findLiveEnvironments).not.toHaveBeenCalled();
  });
});
