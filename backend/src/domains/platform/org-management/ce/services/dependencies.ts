import { TReadOptions } from "@app/domains/lib/data-access";

import { TIncidentContact } from "../models/incident-contact";

export type TIncidentContactStore = {
  listByOrg(orgId: string, options?: TReadOptions): Promise<TIncidentContact[]>;
  findByEmail(orgId: string, email: string, options?: TReadOptions): Promise<TIncidentContact | null>;
  insert(contact: { orgId: string; email: string }): Promise<TIncidentContact>;
  // Null when the org has no contact with that id.
  deleteById(orgId: string, id: string): Promise<TIncidentContact | null>;
};

// User Federation's external group mappings (externalGroupRoleMappingsService), passed in by domains.ts: a role a
// group maps to can't be deleted.
export type TExternalGroupRoleMappings = {
  isRoleMapped(input: { orgId: string; roleId: string }): Promise<boolean>;
};
