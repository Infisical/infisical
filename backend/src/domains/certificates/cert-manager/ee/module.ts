import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import type { TAuditLogFilterResolver } from "@app/domains/platform/audit-log-storage/ce/module";

import { CertificateStore } from "./data-access/certificate-store";
import { CertificateAuditLogFilterService } from "./services/certificate-audit-log-filter/service";

export type TCertManagerEeDeps = {
  db: TDbClient;
};

// What Certificate Manager hands Audit Log Storage: the certificate filter of the audit log search.
export class CertManagerEeModule {
  readonly certificateAuditLogFilterService: TAuditLogFilterResolver;

  constructor({ db }: TCertManagerEeDeps) {
    this.certificateAuditLogFilterService = new CertificateAuditLogFilterService(
      new CertificateStore(poolStoreConnection(db))
    );
  }
}
