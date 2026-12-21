import { TReadOptions } from "@app/domains/lib/data-access";

import type {
  TKubernetesTemplateLinkStore,
  TLdapTemplateLinkStore,
  TOidcTemplateLinkStore
} from "../../ce/services/dependencies";
import { AuthTemplate, TAuthTemplateGatewayColumns } from "../models/auth-template";

// An identity whose config links a template, with what the edit's permission check and the audit log need.
export type TAuthTemplateUsage = {
  identityId: string;
  identityName: string;
  identityProjectId: string | null;
};

// Only the columns an edit sets are written, so a rename never rewrites fields a concurrent edit changed and an edit
// that leaves the gateway alone never restores one a gateway delete cleared.
export type TAuthTemplateChange = {
  name?: string;
  encryptedFields?: Buffer;
  gatewayColumns?: TAuthTemplateGatewayColumns;
};

export type TAuthTemplateStore = {
  insert(template: AuthTemplate): Promise<AuthTemplate>;
  // A change with nothing in it writes nothing and answers the row. Null when the template is gone.
  update(id: string, change: TAuthTemplateChange): Promise<AuthTemplate | null>;
  // Null when the template is gone.
  deleteById(id: string): Promise<AuthTemplate | null>;
  findInOrg(input: { id: string; orgId: string }, options?: TReadOptions): Promise<AuthTemplate | null>;
  // Locks the row until the transaction ends, so an edit or delete serializes with the links that lock it for share.
  findByIdForUpdate(id: string): Promise<AuthTemplate | null>;
  // Newest first. search matches the name case-insensitively, as a LIKE pattern.
  listByOrg(
    orgId: string,
    page: { limit?: number; offset?: number; search?: string },
    options?: TReadOptions
  ): Promise<{ templates: AuthTemplate[]; totalCount: number }>;
  // Across the root org and its sub-orgs, for the plan cap.
  countInOrgTree(rootOrgId: string, options?: TReadOptions): Promise<number>;
  // Newest first.
  listByAuthMethod(input: { orgId: string; authMethod: string }, options?: TReadOptions): Promise<AuthTemplate[]>;
  // The identities whose config of the template's method links it. Only for a method AuthTemplate supports.
  findUsages(input: { templateId: string; authMethod: string }, options?: TReadOptions): Promise<TAuthTemplateUsage[]>;
};

// The stores a template's edit and delete write in one transaction: the template row, then its linked configs.
export type TMachineIdentitiesEeStores = {
  authTemplateStore: TAuthTemplateStore;
  kubernetesAuthStore: TKubernetesTemplateLinkStore;
  oidcAuthStore: TOidcTemplateLinkStore;
  ldapAuthStore: TLdapTemplateLinkStore;
};

// The address check a template's hosts pass before they are stored and copied into configs the platform dials.
export type TTemplateUrlGuard = {
  // Refuses a URL that resolves to a local or private address with the URL validator's own 400, unchanged.
  assertAllowed(url: string): Promise<void>;
  // The same, but a host that does not resolve or a URL that does not parse is a RuleViolationError "Could not resolve
  // the host of the <fieldLabel> '<url, credentials redacted>'. Check the URL and that the host resolves from
  // Infisical." rather than a 500.
  assertResolvable(url: string, fieldLabel: string): Promise<void>;
};
