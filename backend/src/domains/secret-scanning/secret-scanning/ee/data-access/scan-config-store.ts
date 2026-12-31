import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { ScanConfig, TScanConfigRecord } from "../models/scan-config";
import { TScanConfigStore } from "../services/dependencies";

export class ScanConfigStore implements TScanConfigStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByProjectId(projectId: string, options?: TReadOptions): Promise<ScanConfig | null> {
    try {
      const row = await this.connection.reader(options)(TableName.SecretScanningConfig).where({ projectId }).first();
      return row ? ScanConfig.restore(row as TScanConfigRecord) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindSecretScanningConfigByProjectId" });
    }
  }

  async save(config: ScanConfig): Promise<ScanConfig> {
    try {
      const { createdAt, updatedAt, ...columns } = config.toJSON();
      const [row] = await this.connection
        .writer()(TableName.SecretScanningConfig)
        .insert(columns)
        .onConflict("projectId")
        .merge(["content"])
        .returning("*");
      return ScanConfig.restore(row as TScanConfigRecord);
    } catch (error) {
      throw new DatabaseError({ error, name: "SaveSecretScanningConfig" });
    }
  }
}
