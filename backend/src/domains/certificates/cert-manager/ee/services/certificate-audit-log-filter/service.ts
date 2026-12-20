import { RuleViolationError } from "@app/domains/lib/errors";
import type { TAuditLogFilterResolver, TMetadataScope } from "@app/domains/platform/audit-log-storage/ce/module";

import { CertificateLogFilter } from "../../models/certificate-log-filter";
import { CertificateLookup } from "../../models/certificate-lookup";
import type { TCertificateRequestStore, TCertificateStore } from "../dependencies";

const MAX_CERTIFICATES_PER_COMMON_NAME = 1000;

// Turns the certificate audit log filter (an ID, serial, thumbprint or common name) into the logs that mention it.
// The certificate row supplies the ID and serial that events record, so a thumbprint (which no event records) or an ID
// still finds events that only carry the serial, and the reverse. A second lookup by the matched serials collects
// every copy of a certificate that was deleted and imported again, whose events carry a different ID. A common name
// covers every certificate that uses it, renewals included.
export class CertificateAuditLogFilterService implements TAuditLogFilterResolver {
  constructor(
    private readonly certificateStore: TCertificateStore,
    private readonly certificateRequestStore: TCertificateRequestStore
  ) {}

  async resolve({
    orgId,
    projectId,
    value
  }: {
    orgId: string;
    projectId?: string;
    value: string;
  }): Promise<TMetadataScope> {
    const lookup = CertificateLookup.parse(value);

    const identifierMatches = await this.certificateStore.findByAnyIdentifierInOrg({
      orgId,
      projectId,
      ...lookup.toIdentifierQuery()
    });

    const serialsOfCopies = lookup.serialsOfCopies(identifierMatches);
    const copies = serialsOfCopies.length
      ? await this.certificateStore.findByAnyIdentifierInOrg({ orgId, projectId, serialNumbers: serialsOfCopies })
      : [];

    const commonNameMatches = lookup.commonName
      ? await this.certificateStore.findByCommonNameInOrg({
          orgId,
          projectId,
          commonName: lookup.commonName,
          limit: MAX_CERTIFICATES_PER_COMMON_NAME + 1
        })
      : [];
    if (commonNameMatches.length > MAX_CERTIFICATES_PER_COMMON_NAME) {
      throw new RuleViolationError({
        message: `More than ${MAX_CERTIFICATES_PER_COMMON_NAME.toLocaleString("en-US")} certificates use the common name '${value.trim()}'. Filter by the certificate's serial number, thumbprint, or ID instead.`
      });
    }

    const matches = [...identifierMatches, ...copies, ...commonNameMatches];
    const certificateRequestIds = await this.certificateRequestStore.listIdsByCertificateIds([
      ...new Set(matches.map((match) => match.id))
    ]);

    return CertificateLogFilter.create({ lookup, matches, certificateRequestIds }).toMetadataScope();
  }
}
