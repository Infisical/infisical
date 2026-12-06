import { TTransaction } from "@app/domains/lib/transactions";

import type { TAuthTemplateLinks } from "../dependencies";

// The template reads the Kubernetes, LDAP and OIDC attach and update paths need. The legacy template service fills it
// from server/routes until the EE auth templates move into this domain.
export type TAuthTemplateResolver = Pick<TAuthTemplateLinks, "resolveForLink" | "findName">;

export type TAuthTemplateLockStore = {
  // The template's updatedAt under a share lock held until the transaction ends, null when the template is gone.
  findUpdatedAtForShare(templateId: string, tx: TTransaction): Promise<Date | null>;
};
