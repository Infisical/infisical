import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseError } from "@app/lib/errors";

import { SLASH_COMMANDS_TAKEN_MESSAGE } from "../data-access/workflow-integration-store";
import { WorkflowIntegrationProvider } from "../models/enums";
import { TWorkflowIntegrationRecord, WorkflowIntegration } from "../models/workflow-integration";
import { TWorkflowIntegrationFilter, TWorkflowIntegrationStore } from "../services/dependencies";

type TStoredRow = { sequence: number; record: TWorkflowIntegrationRecord };

const copyBuffer = (buffer: Buffer | null) => (buffer ? Buffer.from(buffer) : null);
const copyDate = (date: Date | null) => (date ? new Date(date) : null);

const copyRecord = (record: TWorkflowIntegrationRecord): TWorkflowIntegrationRecord => {
  if (record.provider === WorkflowIntegrationProvider.Slack) {
    return {
      ...record,
      slack: {
        ...record.slack,
        botScopes: [...record.slack.botScopes],
        encryptedBotAccessToken: Buffer.from(record.slack.encryptedBotAccessToken)
      }
    };
  }
  const teams = record.microsoftTeams;
  return {
    ...record,
    microsoftTeams: {
      ...teams,
      encryptedAccessToken: copyBuffer(teams.encryptedAccessToken),
      accessTokenExpiresAt: copyDate(teams.accessTokenExpiresAt),
      encryptedBotAccessToken: copyBuffer(teams.encryptedBotAccessToken),
      botAccessTokenExpiresAt: copyDate(teams.botAccessTokenExpiresAt)
    }
  };
};

const toModel = (row: TStoredRow) => WorkflowIntegration.restore(copyRecord(row.record));

const slugConflict = (slug: string) =>
  new StateConflictError({
    message: `A workflow integration with the slug '${slug}' already exists in this organization.`
  });

export class InMemoryWorkflowIntegrationStore implements TWorkflowIntegrationStore {
  private rows = new Map<string, TStoredRow>();

  private nextSequence = 0;

  snapshot(): unknown {
    return {
      nextSequence: this.nextSequence,
      rows: [...this.rows.entries()].map(([id, row]) => [id, { ...row, record: copyRecord(row.record) }] as const)
    };
  }

  restore(snapshot: unknown) {
    const state = snapshot as { nextSequence: number; rows: (readonly [string, TStoredRow])[] };
    this.nextSequence = state.nextSequence;
    this.rows = new Map(state.rows.map(([id, row]) => [id, { ...row, record: copyRecord(row.record) }]));
  }

  async findById(id: string) {
    return this.read(id);
  }

  async findByIdForUpdate(id: string) {
    return this.read(id);
  }

  async listByOrg(orgId: string, filter?: TWorkflowIntegrationFilter) {
    return this.oldestFirst(
      (row) =>
        row.record.orgId === orgId &&
        (!filter?.provider || row.record.provider === filter.provider) &&
        (!filter?.status || row.record.status === filter.status)
    ).map(toModel);
  }

  private readonly rootOrgOf = new Map<string, string>();

  // An org never placed is its own root.
  placeOrg(orgId: string, rootOrgId: string): void {
    this.rootOrgOf.set(orgId, rootOrgId);
  }

  async countInOrgTreeOf(orgId: string) {
    const rootOf = (id: string) => this.rootOrgOf.get(id) ?? id;
    return [...this.rows.values()].filter((row) => rootOf(row.record.orgId) === rootOf(orgId)).length;
  }

  async listByIds(ids: string[]) {
    return this.oldestFirst((row) => ids.includes(row.record.id)).map(toModel);
  }

  async listMicrosoftTeamsByTenantId(tenantId: string) {
    return this.oldestFirst(
      (row) =>
        row.record.provider === WorkflowIntegrationProvider.MicrosoftTeams &&
        row.record.microsoftTeams.tenantId === tenantId
    ).map(toModel);
  }

  async findSlackWithSlashCommandsByTeamId(teamId: string) {
    const [row] = this.oldestFirst(
      (candidate) =>
        candidate.record.provider === WorkflowIntegrationProvider.Slack &&
        candidate.record.slack.teamId === teamId &&
        candidate.record.slack.slashCommandsEnabled
    );
    return row ? toModel(row) : null;
  }

  async create(integration: WorkflowIntegration) {
    const record = integration.toJSON();
    const duplicate = [...this.rows.values()].some(
      (row) => row.record.orgId === record.orgId && row.record.slug === record.slug
    );
    if (duplicate) throw slugConflict(record.slug);
    this.assertSlashCommandsFree(record);
    if (this.rows.has(record.id))
      throw new DatabaseError({
        error: new Error("duplicate workflow integration"),
        name: "Create workflow integration"
      });
    this.nextSequence += 1;
    this.rows.set(record.id, { sequence: this.nextSequence, record: copyRecord(record) });
  }

  async save(integration: WorkflowIntegration) {
    const record = integration.toJSON();
    const existing = this.rows.get(record.id);
    if (!existing) return;
    const duplicate = [...this.rows.values()].some(
      (row) => row.record.id !== record.id && row.record.orgId === record.orgId && row.record.slug === record.slug
    );
    if (duplicate) throw slugConflict(record.slug);
    this.assertSlashCommandsFree(record);
    this.rows.set(record.id, { sequence: existing.sequence, record: copyRecord(record) });
  }

  async delete(id: string) {
    this.rows.delete(id);
  }

  private assertSlashCommandsFree(record: ReturnType<WorkflowIntegration["toJSON"]>) {
    if (record.provider !== WorkflowIntegrationProvider.Slack || !record.slack.slashCommandsEnabled) return;
    const { teamId } = record.slack;
    const taken = [...this.rows.values()].some(
      (row) =>
        row.record.id !== record.id &&
        row.record.provider === WorkflowIntegrationProvider.Slack &&
        row.record.slack.teamId === teamId &&
        row.record.slack.slashCommandsEnabled
    );
    if (taken) throw new StateConflictError({ message: SLASH_COMMANDS_TAKEN_MESSAGE });
  }

  private read(id: string) {
    const row = this.rows.get(id);
    return row ? toModel(row) : null;
  }

  private oldestFirst(predicate: (row: TStoredRow) => boolean) {
    return [...this.rows.values()].filter(predicate).sort((a, b) => a.sequence - b.sequence);
  }
}
