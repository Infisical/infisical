import { randomUUID } from "node:crypto";

import { AccessScope, ProjectMembershipRole, TableName, TEventOutbox } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { EventResultStatus, EventsModule } from "@app/domains/platform/events/ce/module";

import { buildProjectManagementModule } from "../../testing/project-management-module";
import { ProjectDeletedEventV1 } from "../helpers/project-events";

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
