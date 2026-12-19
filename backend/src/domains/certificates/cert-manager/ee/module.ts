import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import type { TAuditLogFilterResolver } from "@app/domains/platform/audit-log-streams/ce/module";

import { CertificateRequestStore } from "./data-access/certificate-request-store";
import { CertificateStore } from "./data-access/certificate-store";
import { CertificateAuditLogFilterService } from "./services/certificate-audit-log-filter/service";

export type TCertManagerEeDeps = {
  db: TDbClient;
};

// What Certificate Manager hands Audit Log Streams: the certificate filter of the audit log search.
export class CertManagerEeModule {
  readonly certificateAuditLogFilterService: TAuditLogFilterResolver;

  constructor({ db }: TCertManagerEeDeps) {
    const connection = poolStoreConnection(db);
    this.certificateAuditLogFilterService = new CertificateAuditLogFilterService(
      new CertificateStore(connection),
      new CertificateRequestStore(connection)
    );
  }
}
