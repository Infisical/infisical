import { SsoMfaTrust } from "@app/domains/platform/user-accounts/ce/module";

import { OrgSsoSettings, TOrgSsoSettingsRecord } from "../models/org-sso-settings";
import { TOrgSsoSettingsStore } from "../services/dependencies";

export class InMemoryOrgSsoSettingsStore implements TOrgSsoSettingsStore {
  private rows: TOrgSsoSettingsRecord[] = [];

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

  async findByOrgId(orgId: string): Promise<OrgSsoSettings | null> {
    const row = this.rows.find((candidate) => candidate.orgId === orgId);
    return row ? OrgSsoSettings.restore(row) : null;
  }

  // No row lock in memory: the Postgres integration test proves what the lock serializes.
  async findByOrgIdForUpdate(orgId: string): Promise<OrgSsoSettings | null> {
    return this.findByOrgId(orgId);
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
