import { TReadOptions } from "@app/domains/lib/data-access";

import { OidcConfig } from "../models/oidc-config";

// Each provider's config is one row per org (orgId is unique). insert refuses a second one with StateConflictError.
export type TOidcConfigStore = {
  findByOrgId(orgId: string, options?: TReadOptions): Promise<OidcConfig | null>;
  findActiveByOrgId(orgId: string, options?: TReadOptions): Promise<OidcConfig | null>;
  insert(config: OidcConfig): Promise<OidcConfig>;
  // Everything an admin sets, and lastUsed only when the change reset it: sign-ins write lastUsed concurrently. Null
  // when the config was deleted meanwhile.
  saveConfiguration(config: OidcConfig): Promise<OidcConfig | null>;
  saveLastUsed(config: OidcConfig): Promise<void>;
  delete(id: string): Promise<OidcConfig | null>;
};
