import { TTransaction } from "@app/domains/lib/transactions";

import type { TAuthTemplateLinks } from "../dependencies";

// The template reads the Kubernetes, LDAP and OIDC attach and update paths need. The EE auth template service fills it
// through MachineIdentitiesModule.registerAuthTemplateResolver.
export type TAuthTemplateResolver = Pick<TAuthTemplateLinks, "resolveForLink" | "findName">;

export type TAuthTemplateLockStore = {
  // The template's updatedAt under a share lock held until the transaction ends, null when the template is gone.
  findUpdatedAtForShare(templateId: string, tx: TTransaction): Promise<Date | null>;
};

// The configs a template's edit, delete and unlink write: one set-based update each, no model loaded, no event and no
// cache touched, as legacy wrote them. Both answer the identity ids of the rows written.
export type TTemplateLinkedConfigStore<TPatch> = {
  // Copies the template's settings into its configs whose identity is in identityIds; an empty list writes nothing.
  applyTemplateFields(link: { templateId: string; identityIds: string[] }, patch: TPatch): Promise<string[]>;
  // Clears templateId on the template's configs (only those in identityIds when given), keeping the copied settings.
  unlinkTemplate(link: { templateId: string; identityIds?: string[] }): Promise<string[]>;
};
