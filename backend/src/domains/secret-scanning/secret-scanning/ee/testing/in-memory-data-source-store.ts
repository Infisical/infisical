import { DataSource, TDataSourceRecord, TDataSourceSettingsChanges } from "../models/data-source";
import { Scan } from "../models/scan";
import { SecretScanningDataSource, SecretScanningFindingStatus } from "../models/secret-scanning-enums";
import { TDataSourceDetails, TDataSourceStore } from "../services/dependencies";
import { assertUuids, definedChanges, InMemorySecretScanningState } from "./in-memory-secret-scanning-state";
import { TInMemoryStoreAccess } from "./in-memory-store-access";

const goneError = (id: string) => new Error(`Secret Scanning Data Source with ID "${id}" no longer exists`);

export class InMemoryDataSourceStore implements TDataSourceStore {
  constructor(
    private readonly state: InMemorySecretScanningState,
    private readonly access: TInMemoryStoreAccess
  ) {}

  async findById(id: string): Promise<DataSource | null> {
    assertUuids(id);
    return this.findOne((row) => row.id === id);
  }

  async findByIdAndType({ id, type }: { id: string; type: SecretScanningDataSource }): Promise<DataSource | null> {
    assertUuids(id);
    return this.findOne((row) => row.id === id && row.type === type);
  }

  async findByName({ projectId, name }: { projectId: string; name: string }): Promise<DataSource | null> {
    return this.findOne((row) => row.projectId === projectId && row.name === name);
  }

  async findByConnectionId(connectionId: string): Promise<DataSource | null> {
    assertUuids(connectionId);
    return this.findOne((row) => row.connectionId === connectionId);
  }

  async findByGitHubInstallationId(installationId: string): Promise<DataSource | null> {
    return this.findOne((row) => row.type === SecretScanningDataSource.GitHub && row.externalId === installationId);
  }

  async listByProjectId({
    projectId,
    type
  }: {
    projectId: string;
    type?: SecretScanningDataSource;
  }): Promise<DataSource[]> {
    return this.connected()
      .filter((row) => row.projectId === projectId && (!type || row.type === type))
      .map((row) => DataSource.restore(row));
  }

  async listWithDetailsByProjectId(input: {
    projectId: string;
    type?: SecretScanningDataSource;
  }): Promise<{ dataSource: DataSource; details: TDataSourceDetails }[]> {
    const dataSources = await this.listByProjectId(input);
    return dataSources.map((dataSource) => ({ dataSource, details: this.detailsOf(dataSource.id) }));
  }

  async listByIds({ projectId, ids }: { projectId: string; ids: string[] }): Promise<DataSource[]> {
    assertUuids(...ids);
    return [...this.state.dataSources.values()]
      .filter((row) => ids.includes(row.id) && row.projectId === projectId)
      .map((row) => DataSource.restore(row));
  }

  async findNamesInOrg({ orgId, ids }: { orgId: string; ids: string[] }): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    assertUuids(orgId, ...ids);
    return new Map(
      [...this.state.dataSources.values()]
        .filter((row) => ids.includes(row.id) && this.state.orgIdOf(row.projectId) === orgId)
        .map(({ id, name }) => [id, name])
    );
  }

  async insert(dataSource: DataSource): Promise<DataSource> {
    this.access.assertCanWrite();
    // Every unique violation, on the primary key too, is reported as a taken name.
    if (this.state.dataSources.has(dataSource.id)) throw DataSource.nameTaken(dataSource);
    this.assertNameIsFree(dataSource);
    const now = new Date();
    const row = { ...dataSource.toJSON(), createdAt: now, updatedAt: now };
    this.state.insertDataSource(row);
    return DataSource.restore(row);
  }

  async saveSettings(
    { id, projectId }: DataSource,
    changes: TDataSourceSettingsChanges & { encryptedCredentials?: Buffer | null }
  ): Promise<DataSource | null> {
    if (changes.name !== undefined && this.state.dataSources.has(id)) {
      this.assertNameIsFree({ id, name: changes.name, projectId });
    }
    return this.update(id, changes);
  }

  async saveCredentials({
    dataSourceId,
    encryptedCredentials
  }: {
    dataSourceId: string;
    encryptedCredentials: Buffer;
  }): Promise<void> {
    if (!this.update(dataSourceId, { encryptedCredentials })) throw goneError(dataSourceId);
  }

  async markDisconnected(dataSourceId: string): Promise<void> {
    if (!this.update(dataSourceId, { isDisconnected: true })) throw goneError(dataSourceId);
  }

  async deleteById(id: string): Promise<void> {
    this.access.assertCanWrite();
    assertUuids(id);
    if (!this.state.deleteDataSource(id)) throw goneError(id);
  }

  private connected(): TDataSourceRecord[] {
    return [...this.state.dataSources.values()].filter(({ connectionId }) => connectionId !== null);
  }

  private findOne(matches: (row: TDataSourceRecord) => boolean): DataSource | null {
    const row = this.connected().find(matches);
    return row ? DataSource.restore(row) : null;
  }

  private update(id: string, changes: Partial<TDataSourceRecord>): DataSource | null {
    this.access.assertCanWrite();
    assertUuids(id);
    const set = definedChanges(changes);
    const row = this.state.dataSources.get(id);
    if (!row) return null;
    const updated = { ...row, ...set, updatedAt: new Date() };
    this.state.dataSources.set(id, updated);
    return DataSource.restore(updated);
  }

  private assertNameIsFree({ id, name, projectId }: Pick<TDataSourceRecord, "id" | "name" | "projectId">) {
    const isTaken = [...this.state.dataSources.values()].some(
      (row) => row.id !== id && row.projectId === projectId && row.name === name
    );
    if (isTaken) throw DataSource.nameTaken({ name, projectId });
  }

  private detailsOf(dataSourceId: string): TDataSourceDetails {
    const resourceIds = this.state.resourceIdsIn(dataSourceId);
    const scans = this.state.newestScans(({ resourceId }) => resourceIds.includes(resourceId));
    const unresolvedFindings = [...this.state.findings.values()].filter(
      (finding) =>
        finding.status === SecretScanningFindingStatus.Unresolved &&
        resourceIds.some((resourceId) => this.state.resourceIdsOf(finding).has(resourceId))
    );

    return {
      ...Scan.summarize(scans),
      unresolvedFindings: scans.length ? unresolvedFindings.length : null,
      resourceCount: resourceIds.length
    };
  }
}
