import { ScanConfig } from "../models/scan-config";
import { TScanConfigStore } from "../services/dependencies";
import { InMemorySecretScanningState } from "./in-memory-secret-scanning-state";
import { TInMemoryStoreAccess } from "./in-memory-store-access";

export class InMemoryScanConfigStore implements TScanConfigStore {
  constructor(
    private readonly state: InMemorySecretScanningState,
    private readonly access: TInMemoryStoreAccess
  ) {}

  async findByProjectId(projectId: string): Promise<ScanConfig | null> {
    const row = this.state.scanConfigs.get(projectId);
    return row ? ScanConfig.restore(row) : null;
  }

  async save(config: ScanConfig): Promise<ScanConfig> {
    this.access.assertCanWrite();
    const now = new Date();
    const existing = this.state.scanConfigs.get(config.projectId);
    const row = existing
      ? { ...existing, content: config.content, updatedAt: now }
      : { ...config.toJSON(), createdAt: now, updatedAt: now };
    this.state.scanConfigs.set(row.projectId, row);
    return ScanConfig.restore(row);
  }
}
