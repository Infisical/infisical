import { randomUUID } from "node:crypto";

import { Knex } from "knex";

import { AccessScope, ProjectMembershipRole, ProjectType, TableName, TEventOutbox } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { ActorRef } from "@app/domains/platform/access-control/ce/module";
import { EventResultStatus, EventsModule } from "@app/domains/platform/events/ce/module";

import { buildProjectManagementModule } from "../../testing/project-management-module";
import { ProjectDeletedEventV1 } from "../helpers/project-events";
import { TCreateProjectInput } from "./service";

// Project create and the workspace limit check, both on the caller's transaction (see ../../../AGENTS.md).
describe("ProjectLifecycleService.within(tx).createProject", () => {
  const h = setupIntegration();

  const build = () => {
    const { projects, projectManagement } = buildProjectManagementModule(h.db);
    return {
      within: (tx: ReturnType<typeof sealKnexTransaction>) => ({
        lockAndCountWorkspaces: (orgId: string) => projects.projectsService.within(tx).lockAndCountWorkspaces(orgId),
        createProject: (input: TCreateProjectInput) =>
          projectManagement.projectLifecycleService.within(tx).createProject(input)
      }),
      countWorkspaces: (orgId: string) => projects.projectsService.countWorkspaces(orgId)
    };
  };

  const orgTree = async () => {
    const root = await h.factories.organization();
    const sub = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    return { root, sub };
  };

  const insertProject = (trx: Knex, orgId: string) => {
    const id = randomUUID();
    return trx(TableName.Project).insert({
      name: `project-${id}`,
      slug: `project-${id}`,
      type: ProjectType.SecretManager,
      orgId
    });
  };

  test("should let exactly one of several concurrent creates take the last workspace slot", async () => {
    // Setup
    const { root } = await orgTree();
    await h.factories.project({ orgId: root.id });
    const service = build();
    const workspaceLimit = 2;
    const creates = 5;
    // Without the lock every create counts before any inserts; with it, the others wait out this window.
    let counted = 0;
    let allCounted!: () => void;
    const everyoneCounted = new Promise<void>((resolve) => {
      allCounted = resolve;
    });
    const raceWindow = () =>
      Promise.race([
        everyoneCounted,
        new Promise((resolve) => {
          setTimeout(resolve, 200);
        })
      ]);

    // Action
    const results = await Promise.allSettled(
      Array.from({ length: creates }, () =>
        h.db.transaction(async (trx) => {
          const used = await service.within(sealKnexTransaction(trx)).lockAndCountWorkspaces(root.id);
          counted += 1;
          if (counted === creates) allCounted();
          await raceWindow();
          if (used >= workspaceLimit) throw new Error("limit reached");
          await service.within(sealKnexTransaction(trx)).createProject({
            project: { orgId: root.id, name: `project-${randomUUID()}`, type: ProjectType.SecretManager }
          });
        })
      )
    );

    // Assert
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await service.countWorkspaces(root.id)).toBe(workspaceLimit);
  });

  test("should count workspaces the caller's transaction already wrote", async () => {
    // Setup
    const { root } = await orgTree();
    const service = build();

    // Action
    const used = await h.db.transaction(async (trx) => {
      await insertProject(trx, root.id);
      await insertProject(trx, root.id);
      return service.within(sealKnexTransaction(trx)).lockAndCountWorkspaces(root.id);
    });

    // Assert
    expect(used).toBe(2);
  });

  const projectMembers = async (projectId: string) =>
    h
      .db(TableName.Membership)
      .join(TableName.MembershipRole, `${TableName.MembershipRole}.membershipId`, `${TableName.Membership}.id`)
      .where({ scope: AccessScope.Project, scopeProjectId: projectId })
      .select("actorUserId", "actorIdentityId", "actorGroupId", "role", "customRoleId");

  test("should create the project with its creator as admin and the template's roles and members", async () => {
    // Setup
    const { root } = await orgTree();
    const creator = await h.factories.user();
    const member = await h.factories.user();
    const roleless = await h.factories.user();
    const service = build();

    // Action
    const project = await h.db.transaction((trx) =>
      service.within(sealKnexTransaction(trx)).createProject({
        project: {
          orgId: root.id,
          name: "Payments",
          slug: `payments-${randomUUID().slice(0, 8)}`,
          type: ProjectType.SecretManager
        },
        template: {
          roles: [{ slug: "auditor", name: "Auditor", permissions: [] }],
          members: [
            { actor: ActorRef.user(member.id), roles: ["auditor", ProjectMembershipRole.Viewer, "unknown-role"] },
            { actor: ActorRef.user(roleless.id), roles: ["unknown-role"] }
          ]
        },
        creator: ActorRef.user(creator.id)
      })
    );

    // Assert
    const [role] = await h.db(TableName.Role).where({ projectId: project.id });
    expect(role).toMatchObject({ slug: "auditor", name: "Auditor" });
    const members = await projectMembers(project.id);
    expect(members).toHaveLength(3);
    expect(members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ actorUserId: creator.id, role: ProjectMembershipRole.Admin, customRoleId: null }),
        expect.objectContaining({ actorUserId: member.id, role: ProjectMembershipRole.Custom, customRoleId: role.id }),
        expect.objectContaining({ actorUserId: member.id, role: ProjectMembershipRole.Viewer, customRoleId: null })
      ])
    );
  });

  test("should refuse a chosen slug a project scheduled for deletion still holds", async () => {
    // Setup
    const { root } = await orgTree();
    const { project: held } = await h.factories.project({ orgId: root.id });
    await h
      .db(TableName.Project)
      .where({ id: held.id })
      .update({ deleteAfter: new Date(Date.now() + 60_000) });
    const service = build();

    // Action
    const create = h.db.transaction((trx) =>
      service.within(sealKnexTransaction(trx)).createProject({
        project: { orgId: root.id, name: "Again", slug: held.slug, type: ProjectType.SecretManager }
      })
    );

    // Assert
    await expect(create).rejects.toThrow(
      new RuleViolationError({
        message: `Project slug '${held.slug}' is held by a pending-deletion project. Permanently delete that project first, then retry.`
      })
    );
  });

  test("should refuse a slug a live project of the org already uses", async () => {
    // Setup
    const { root } = await orgTree();
    const { project: taken } = await h.factories.project({ orgId: root.id });
    const service = build();

    // Action
    const create = h.db.transaction((trx) =>
      service.within(sealKnexTransaction(trx)).createProject({
        project: { orgId: root.id, name: "Dup", slug: taken.slug, type: ProjectType.SecretManager }
      })
    );

    // Assert
    await expect(create).rejects.toThrow(
      `A project with the slug "${taken.slug}" already exists in your organization. Please choose a different name or slug.`
    );
  });

  test("should leave no project, role or membership when the caller's transaction rolls back", async () => {
    // Setup
    const { root } = await orgTree();
    const creator = await h.factories.user();
    const service = build();
    const slug = `rollback-${randomUUID().slice(0, 8)}`;

    // Action
    const create = h.db.transaction(async (trx) => {
      await service.within(sealKnexTransaction(trx)).createProject({
        project: { orgId: root.id, name: "Rollback", slug, type: ProjectType.SecretManager },
        template: { roles: [{ slug: "auditor", name: "Auditor", permissions: [] }], members: [] },
        creator: ActorRef.user(creator.id)
      });
      throw new Error("caller failed after the create");
    });

    // Assert
    await expect(create).rejects.toThrow("caller failed after the create");
    const project = await h.db(TableName.Project).where({ orgId: root.id, slug }).first();
    expect(project).toBeUndefined();
    expect(await h.db(TableName.Membership).where({ scope: AccessScope.Project, actorUserId: creator.id })).toEqual([]);
  });
});

// The cleanup worker's last step as it runs it: its own Knex transaction, Projects joined through within(tx).
describe("ProjectLifecycleService hard delete on Postgres", () => {
  const h = setupIntegration();

  const build = () => {
    const consumer = `it-project-deleted-${randomUUID().slice(0, 8)}`;
    const events = new EventsModule({
      db: h.db,
      queueService: {} as never,
      cronJob: {} as never,
      isSecondaryInstance: false,
      isGeneralWorkerRunModeEnabled: false,
      isTelemetryEnabled: false
    });
    events.registerConsumer({
      name: consumer,
      dataSchema: ProjectDeletedEventV1.data,
      subscribesTo: (type) => type === ProjectDeletedEventV1.type,
      handle: async (batch) => batch.map((event) => ({ id: event.id, status: EventResultStatus.Delivered }))
    });
    const { projectLifecycleService } = buildProjectManagementModule(h.db, {
      eventEmitterService: events.eventEmitterService
    }).projectManagement;
    const outbox = () => h.db(TableName.EventOutbox).where({ consumer }).select<TEventOutbox[]>("*");
    return { projectLifecycleService, outbox };
  };

  const arrangeProject = async () => {
    const { org, admin } = await h.factories.tenant();
    const { project } = await h.factories.project({
      orgId: org.id,
      softDeletedAt: new Date(),
      deleteAfter: new Date(Date.now() - 1000)
    });
    await h.factories.projectMembership({
      orgId: org.id,
      projectId: project.id,
      userId: admin.id,
      role: ProjectMembershipRole.Admin
    });
    return { org, project };
  };

  const membershipsOf = (projectId: string) =>
    h.db(TableName.Membership).where({ scope: AccessScope.Project, scopeProjectId: projectId }).select("*");

  test("should remove the project and its memberships and write one event in the caller's transaction", async () => {
    // Setup
    const { projectLifecycleService, outbox } = build();
    const { org, project } = await arrangeProject();

    // Action
    const deleted = await h.db.transaction((trx) =>
      projectLifecycleService.within(sealKnexTransaction(trx)).hardDeleteProject(project.id)
    );

    // Assert
    expect(deleted?.id).toBe(project.id);
    expect(await h.db(TableName.Project).where({ id: project.id }).first()).toBeUndefined();
    expect(await membershipsOf(project.id)).toEqual([]);
    const rows = await outbox();
    expect(rows.map((row) => row.eventType)).toEqual([ProjectDeletedEventV1.type]);
    expect(rows[0].payload).toMatchObject({ projectId: project.id, orgId: org.id, type: project.type });
  });

  test("should keep the project, its memberships and no event when the worker's transaction rolls back", async () => {
    // Setup
    const { projectLifecycleService, outbox } = build();
    const { project } = await arrangeProject();

    // Action
    const result = h.db.transaction(async (trx) => {
      await projectLifecycleService.within(sealKnexTransaction(trx)).hardDeleteProject(project.id);
      throw new Error("releasing the KMS keys failed");
    });

    // Assert
    await expect(result).rejects.toThrow("releasing the KMS keys failed");
    expect(await h.db(TableName.Project).where({ id: project.id }).first()).toBeDefined();
    expect(await membershipsOf(project.id)).toHaveLength(1);
    expect(await outbox()).toEqual([]);
  });
});
