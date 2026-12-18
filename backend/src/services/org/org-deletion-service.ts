import { Knex } from "knex";

import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { TOrganizationView, TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { THoneyTokenCleanupServiceFactory } from "@app/ee/services/honey-token/honey-token-cleanup-service";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TReminderServiceFactory } from "@app/services/reminder/reminder-types";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";
import { TSecretDALFactory } from "@app/services/secret/secret-dal";
import { fnDeleteProjectSecretReminders } from "@app/services/secret/secret-fns";

import { TOrgDALFactory } from "./org-dal";

type TOrgDeletionServiceFactoryDep = {
  orgDAL: Pick<TOrgDALFactory, "transaction">;
  organizationsService: Pick<TOrganizationsService, "within">;
  projectDAL: Pick<TProjectDALFactory, "find">;
  secretDAL: Pick<TSecretDALFactory, "find">;
  folderDAL: Pick<TSecretFolderDALFactory, "findByProjectId">;
  reminderService: Pick<TReminderServiceFactory, "deleteReminderBySecretId">;
  honeyTokenCleanupService: Pick<THoneyTokenCleanupServiceFactory, "revokeOrgHoneyTokens">;
};

export type TOrgDeletionServiceFactory = ReturnType<typeof orgDeletionServiceFactory>;

// Cleans up what the org's cascade misses, then Organizations deletes the org and emits the event in the same tx.
export const orgDeletionServiceFactory = ({
  orgDAL,
  organizationsService,
  projectDAL,
  secretDAL,
  folderDAL,
  reminderService,
  honeyTokenCleanupService
}: TOrgDeletionServiceFactoryDep) => {
  // assertDeletable runs twice: before the cleanup, which can't be undone, and in the delete's tx, so its locks hold.
  const deleteOrganization = async (
    orgId: string,
    assertDeletable?: (tx?: Knex) => Promise<void>
  ): Promise<TOrganizationView> => {
    await assertDeletable?.();

    // Outside the tx on purpose: the cleanup grabs its own connections, so inside it we'd hold one
    // pool conn while waiting on another.
    const projects = await projectDAL.find({ orgId });
    for await (const project of projects) {
      await fnDeleteProjectSecretReminders(project, {
        secretDAL,
        reminderService,
        folderDAL
      });
    }
    await honeyTokenCleanupService.revokeOrgHoneyTokens(orgId);

    return orgDAL.transaction(async (tx) => {
      await assertDeletable?.(tx);
      return organizationsService.within(sealKnexTransaction(tx)).deleteOrganization(orgId);
    });
  };

  return { deleteOrganization };
};
