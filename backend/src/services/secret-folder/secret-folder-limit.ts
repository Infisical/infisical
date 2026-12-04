import { Knex } from "knex";

import { ResourceLimit, TResourceLimits } from "@app/lib/resource-limits";

import { TSecretFolderDALFactory } from "./secret-folder-dal";

// Counts folders the user created in the environment. countByEnvId leaves out the root folder and
// reserved replication folders.
export const assertEnvironmentFolderCapacity = async ({
  resourceLimits,
  folderDAL,
  envId,
  environment,
  adding = 1,
  freeing = 0,
  counted,
  tx,
  describe
}: {
  resourceLimits: TResourceLimits;
  folderDAL: Pick<TSecretFolderDALFactory, "countByEnvId">;
  envId: string;
  environment: string;
  adding?: number;
  // Rows still in the count that this same transaction will delete. A replacement creates the new
  // folder before it deletes the old one, so the cap is the count after both.
  freeing?: number;
  // Reuse the count for later inserts in this transaction, and store the count after this one.
  counted?: Map<string, number>;
  tx: Knex;
  describe?: (max: number) => string;
}) => {
  if (resourceLimits.max(ResourceLimit.FoldersPerEnvironment) === null) return;

  const remembered = counted?.get(envId);
  const used = remembered !== undefined ? remembered : Math.max(0, (await folderDAL.countByEnvId(envId, tx)) - freeing);
  resourceLimits.assertWithin({
    limit: ResourceLimit.FoldersPerEnvironment,
    used,
    adding,
    describe:
      describe ??
      ((max) =>
        adding > 1
          ? `Creating ${adding} folders would take environment '${environment}' past the maximum of ${max} folders. Delete folders you no longer use before creating more.`
          : `Environment '${environment}' already has the maximum of ${max} folders. Delete folders you no longer use before creating another.`)
  });
  counted?.set(envId, used + adding);
};
