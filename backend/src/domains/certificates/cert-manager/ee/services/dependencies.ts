import type { TReadOptions } from "@app/domains/lib/data-access";

import type { TCertificateIdentifierQuery } from "../models/certificate-lookup";

export type TCertificateMatch = { id: string; serialNumber: string };

// In the org, or in one of its projects with projectId. Deleted certificates included.
export type TCertificateStore = {
  // Any of the identifiers matches. Serials compare exactly. Nothing to look up matches nothing.
  findByAnyIdentifierInOrg(
    input: TCertificateIdentifierQuery & { orgId: string; projectId?: string },
    options?: TReadOptions
  ): Promise<TCertificateMatch[]>;
  // Compared case-insensitively. At most limit rows, in no order.
  findByCommonNameInOrg(
    input: { orgId: string; projectId?: string; commonName: string; limit: number },
    options?: TReadOptions
  ): Promise<TCertificateMatch[]>;
};

export type TCertificateRequestStore = {
  listIdsByCertificateIds(certificateIds: string[], options?: TReadOptions): Promise<string[]>;
};
