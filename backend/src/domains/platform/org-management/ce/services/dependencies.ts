import { TReadOptions } from "@app/domains/lib/data-access";

import { TIncidentContact } from "../models/incident-contact";

export type TIncidentContactStore = {
  listByOrg(orgId: string, options?: TReadOptions): Promise<TIncidentContact[]>;
  findByEmail(orgId: string, email: string, options?: TReadOptions): Promise<TIncidentContact | null>;
  insert(contact: { orgId: string; email: string }): Promise<TIncidentContact>;
  // Null when the org has no contact with that id.
  deleteById(orgId: string, id: string): Promise<TIncidentContact | null>;
};

// Read-only (User Federation's), so a mapped role isn't deleted from under it.
export type TExternalGroupRoleMappingStore = {
  isRoleMapped(input: { orgId: string; roleId: string }, options?: TReadOptions): Promise<boolean>;
};
