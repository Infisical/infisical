import { Knex } from "knex";

import { selectAllTableCols } from "@app/lib/knex";

import { TableName } from "../schemas";
import { getMigrationEnvConfig } from "./utils/env-config";
import { getMigrationEncryptionServices } from "./utils/services";

export async function up(knex: Knex) {
  const existingSuperAdminsWithGithubConnection = await knex(TableName.SuperAdmin)
    .select(selectAllTableCols(TableName.SuperAdmin))
    .whereNotNull(`${TableName.SuperAdmin}.encryptedGitHubAppConnectionClientId`);

  const envConfig = await getMigrationEnvConfig(knex);
  const { kmsRootKeyService } = await getMigrationEncryptionServices({ envConfig, db: knex });

  const decryptor = kmsRootKeyService.decryptWithRootKey();
  const encryptor = kmsRootKeyService.encryptWithRootKey();

  const tasks = existingSuperAdminsWithGithubConnection.map(async (admin) => {
    const overrides = (
      admin.encryptedEnvOverrides
        ? JSON.parse((await decryptor(Buffer.from(admin.encryptedEnvOverrides))).toString())
        : {}
    ) as Record<string, string>;

    if (admin.encryptedGitHubAppConnectionClientId) {
      overrides.INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID = (
        await decryptor(admin.encryptedGitHubAppConnectionClientId)
      ).toString();
    }

    if (admin.encryptedGitHubAppConnectionClientSecret) {
      overrides.INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET = (
        await decryptor(admin.encryptedGitHubAppConnectionClientSecret)
      ).toString();
    }

    if (admin.encryptedGitHubAppConnectionPrivateKey) {
      overrides.INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY = (
        await decryptor(admin.encryptedGitHubAppConnectionPrivateKey)
      ).toString();
    }

    if (admin.encryptedGitHubAppConnectionSlug) {
      overrides.INF_APP_CONNECTION_GITHUB_APP_SLUG = (
        await decryptor(admin.encryptedGitHubAppConnectionSlug)
      ).toString();
    }

    if (admin.encryptedGitHubAppConnectionId) {
      overrides.INF_APP_CONNECTION_GITHUB_APP_ID = (await decryptor(admin.encryptedGitHubAppConnectionId)).toString();
    }

    const encryptedEnvOverrides = encryptor(Buffer.from(JSON.stringify(overrides)));

    await knex(TableName.SuperAdmin).where({ id: admin.id }).update({
      encryptedEnvOverrides
    });
  });

  await Promise.all(tasks);
}

export async function down() {
  // No down migration needed as this migration is only for data transformation
  // and does not change the schema.
}
