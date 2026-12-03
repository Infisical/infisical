import { TableName, TOrganizations } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { SsoMfaTrust } from "@app/services/auth/auth-type";

import { OrgSsoSettings } from "../models/org-sso-settings";
import { TOrgSsoSettingsStore } from "../services/dependencies";

type TSsoColumns = Pick<
  TOrganizations,
  | "id"
  | "authEnforced"
  | "scimEnabled"
  | "googleSsoAuthEnforced"
  | "googleSsoAuthLastUsed"
  | "bypassOrgAuthEnabled"
  | "ssoMfaTrust"
>;

const SSO_COLUMNS = [
  "id",
  "authEnforced",
  "scimEnabled",
  "googleSsoAuthEnforced",
  "googleSsoAuthLastUsed",
  "bypassOrgAuthEnabled",
  "ssoMfaTrust"
] as const;

const toSettings = (row: TSsoColumns) =>
  OrgSsoSettings.restore({
    orgId: row.id,
    authEnforced: Boolean(row.authEnforced),
    scimEnabled: Boolean(row.scimEnabled),
    googleSsoAuthEnforced: row.googleSsoAuthEnforced,
    googleSsoAuthLastUsed: row.googleSsoAuthLastUsed ?? null,
    bypassOrgAuthEnabled: row.bypassOrgAuthEnabled,
    ssoMfaTrust: row.ssoMfaTrust as SsoMfaTrust
  });

// The org row's other columns belong to Organizations and other domains; this store reads and writes only these.
export class OrgSsoSettingsStore implements TOrgSsoSettingsStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByOrgId(orgId: string, options?: TReadOptions): Promise<OrgSsoSettings | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.Organization)
        .where({ id: orgId })
        .first(...SSO_COLUMNS)) as TSsoColumns | undefined;
      return row ? toSettings(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindOrgSsoSettings" });
    }
  }

  async findByOrgIdForUpdate(orgId: string): Promise<OrgSsoSettings | null> {
    try {
      const row = (await this.connection
        .writer()(TableName.Organization)
        .where({ id: orgId })
        .forNoKeyUpdate()
        .first(...SSO_COLUMNS)) as TSsoColumns | undefined;
      return row ? toSettings(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "LockOrgSsoSettings" });
    }
  }

  async saveSignInSettings(settings: OrgSsoSettings): Promise<OrgSsoSettings | null> {
    const { authEnforced, googleSsoAuthEnforced, bypassOrgAuthEnabled, ssoMfaTrust } = settings.toJSON();
    try {
      const [row] = (await this.connection
        .writer()(TableName.Organization)
        .where({ id: settings.orgId })
        .update({ authEnforced, googleSsoAuthEnforced, bypassOrgAuthEnabled, ssoMfaTrust })
        .returning([...SSO_COLUMNS])) as TSsoColumns[];
      return row ? toSettings(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "UpdateOrgSsoSettings" });
    }
  }

  async saveScimEnabled(settings: OrgSsoSettings): Promise<void> {
    await this.update(settings.orgId, { scimEnabled: settings.isScimEnabled }, "UpdateOrgScimEnabled");
  }

  async saveEnforcementDisabled(settings: OrgSsoSettings): Promise<void> {
    await this.update(
      settings.orgId,
      { authEnforced: settings.isSsoEnforced, scimEnabled: settings.isScimEnabled },
      "UpdateOrgSsoEnforcement"
    );
  }

  async saveGoogleSsoLastUsed(settings: OrgSsoSettings): Promise<void> {
    await this.update(
      settings.orgId,
      { googleSsoAuthLastUsed: settings.toJSON().googleSsoAuthLastUsed },
      "UpdateOrgGoogleSsoLastUsed"
    );
  }

  private async update(orgId: string, columns: Partial<TSsoColumns>, name: string): Promise<void> {
    try {
      await this.connection.writer()(TableName.Organization).where({ id: orgId }).update(columns);
    } catch (error) {
      throw new DatabaseError({ error, name });
    }
  }
}
