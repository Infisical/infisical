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
  tx,
  describe
}: {
  resourceLimits: TResourceLimits;
  folderDAL: Pick<TSecretFolderDALFactory, "countByEnvId">;
  envId: string;
  environment: string;
  adding?: number;
  tx: Knex;
  describe?: (max: number) => string;
}) => {
  if (resourceLimits.max(ResourceLimit.FoldersPerEnvironment) === null) return;

  const used = await folderDAL.countByEnvId(envId, tx);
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
};
