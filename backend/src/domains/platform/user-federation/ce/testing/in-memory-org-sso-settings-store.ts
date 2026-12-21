import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { SsoMfaTrust } from "@app/domains/platform/user-accounts/ce/module";

import { OrgSsoSettings, TOrgSsoSettingsRecord } from "../models/org-sso-settings";
import { TOrgSsoSettingsStore } from "../services/dependencies";

export class InMemoryOrgSsoSettingsStore implements TOrgSsoSettingsStore {
  private rows: TOrgSsoSettingsRecord[] = [];

  // What a replica that hasn't caught up still returns, by org. Reads that don't ask for the primary get it.
  private readonly replicaRows = new Map<string, TOrgSsoSettingsRecord>();

  // An org as created: nothing enforced, nothing used.
  addOrg(orgId: string, overrides: Partial<TOrgSsoSettingsRecord> = {}): void {
    this.rows.push({
      orgId,
      authEnforced: false,
      scimEnabled: false,
      googleSsoAuthEnforced: false,
      googleSsoAuthLastUsed: null,
      bypassOrgAuthEnabled: false,
      ssoMfaTrust: SsoMfaTrust.None,
      trustSsoEmails: false,
      ...overrides
    });
  }

  // Freezes what the replica returns for the org as it is now; later writes reach only the primary.
  lagReplica(orgId: string): void {
    const row = this.rows.find((candidate) => candidate.orgId === orgId);
    if (row) this.replicaRows.set(orgId, { ...row });
  }

  async findByOrgId(orgId: string, options?: TReadOptions): Promise<OrgSsoSettings | null> {
    const stale = options?.readFrom === ReadFrom.Primary ? undefined : this.replicaRows.get(orgId);
    const row = stale ?? this.rows.find((candidate) => candidate.orgId === orgId);
    return row ? OrgSsoSettings.restore(row) : null;
  }

  // No row lock in memory: the Postgres integration test proves what the lock serializes.
  async findByOrgIdForUpdate(orgId: string): Promise<OrgSsoSettings | null> {
    return this.findByOrgId(orgId, { readFrom: ReadFrom.Primary });
  }

  async saveSignInSettings(settings: OrgSsoSettings): Promise<OrgSsoSettings | null> {
    const { authEnforced, googleSsoAuthEnforced, bypassOrgAuthEnabled, ssoMfaTrust, trustSsoEmails } =
      settings.toJSON();
    const row = this.update(settings.orgId, {
      authEnforced,
      googleSsoAuthEnforced,
      bypassOrgAuthEnabled,
      ssoMfaTrust,
      trustSsoEmails
    });
    return row ? OrgSsoSettings.restore(row) : null;
  }

  // The legacy org update writes scimEnabled outside this store.
  setScimEnabled(orgId: string, scimEnabled: boolean): void {
    this.update(orgId, { scimEnabled });
  }

  async saveEnforcementDisabled(settings: OrgSsoSettings): Promise<void> {
    this.update(settings.orgId, { authEnforced: settings.isSsoEnforced, scimEnabled: settings.isScimEnabled });
  }

  async saveGoogleSsoLastUsed(settings: OrgSsoSettings): Promise<void> {
    this.update(settings.orgId, { googleSsoAuthLastUsed: settings.toJSON().googleSsoAuthLastUsed });
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TOrgSsoSettingsRecord[]).map((row) => ({ ...row }));
  }

  private update(orgId: string, columns: Partial<TOrgSsoSettingsRecord>): TOrgSsoSettingsRecord | undefined {
    const row = this.rows.find((candidate) => candidate.orgId === orgId);
    if (row) Object.assign(row, columns);
    return row;
  }
}
