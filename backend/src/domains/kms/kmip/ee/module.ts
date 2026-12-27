import { TDbClient } from "@app/db";
import { TKmsPermissionService } from "@app/domains/kms/kms/ce/module";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import {
  TResourceAuthMethodService,
  TResourceLoginService,
  TResourceTokenService
} from "@app/domains/platform/resource-auth/ce/module";

import { KmipClientCertificateStore } from "./data-access/kmip-client-certificate-store";
import { KmipClientStore } from "./data-access/kmip-client-store";
import { PostgresKmipLocks } from "./data-access/kmip-locks";
import { KmipServerCertificateStore } from "./data-access/kmip-server-certificate-store";
import { KmipServerStore } from "./data-access/kmip-server-store";
import { OrgKmipCaStore } from "./data-access/org-kmip-ca-store";
import { TKmipStores } from "./services/dependencies";
import { KmipClientService, TKmipClientService } from "./services/kmip-clients/service";
import { KmipOperationService, TKmipOperationService } from "./services/kmip-operations/service";
import { KmipReadService, TKmipReadService } from "./services/kmip-read/service";
import { KmipServerLoginService, TKmipServerLoginService } from "./services/kmip-server-login/service";
import { KmipServerService, TKmipServerService } from "./services/kmip-servers/service";
import { OrgKmipCaService } from "./services/org-kmip-ca/service";

export type TKmipEeDeps = {
  db: TDbClient;
  kmsPermissionService: TKmsPermissionService;
  kmsKeyService: TKmsKeyService;
  kmsDataKeyService: TKmsDataKeyService;
  orgPermissionService: TOrgPermissionService;
  licenseService: TLicenseService;
  resourceAuthMethodService: TResourceAuthMethodService;
  resourceLoginService: TResourceLoginService;
  resourceTokenService: TResourceTokenService;
};

// Lets applications use a KMS project's symmetric keys over the KMIP protocol: the clients, the servers that speak it
// for them, and the certificates both present.
export class KmipEeModule {
  readonly kmipClientService: TKmipClientService;

  readonly kmipOperationService: TKmipOperationService;

  readonly kmipServerService: TKmipServerService;

  readonly kmipServerLoginService: TKmipServerLoginService;

  readonly kmipReadService: TKmipReadService;

  constructor(deps: TKmipEeDeps) {
    const connection = poolStoreConnection(deps.db);
    const kmipClientStore = new KmipClientStore(connection);
    const kmipClientCertificateStore = new KmipClientCertificateStore(connection);
    const kmipServerStore = new KmipServerStore(connection);
    const kmipServerCertificateStore = new KmipServerCertificateStore(connection);
    const orgKmipCaStore = new OrgKmipCaStore(connection);
    const transactionRunner = new TransactionRunner<TKmipStores>(deps.db, (trx) => {
      const trxConnection = singleStoreConnection(trx);
      return {
        kmipServerStore: new KmipServerStore(trxConnection),
        orgKmipCaStore: new OrgKmipCaStore(trxConnection),
        kmipLocks: new PostgresKmipLocks(trx)
      };
    });

    const orgKmipCaService = new OrgKmipCaService(transactionRunner, orgKmipCaStore, deps.kmsDataKeyService);
    this.kmipClientService = new KmipClientService(
      kmipClientStore,
      kmipClientCertificateStore,
      deps.kmsPermissionService,
      deps.licenseService,
      orgKmipCaService
    );
    this.kmipOperationService = new KmipOperationService(
      kmipClientStore,
      kmipClientCertificateStore,
      kmipServerCertificateStore,
      deps.kmsKeyService,
      deps.orgPermissionService
    );
    this.kmipServerService = new KmipServerService(
      transactionRunner,
      kmipServerStore,
      kmipServerCertificateStore,
      deps.orgPermissionService,
      deps.resourceAuthMethodService,
      deps.licenseService,
      deps.kmsDataKeyService,
      orgKmipCaService
    );
    this.kmipServerLoginService = new KmipServerLoginService(
      transactionRunner,
      kmipServerStore,
      deps.orgPermissionService,
      deps.resourceAuthMethodService,
      deps.resourceLoginService,
      deps.resourceTokenService
    );
    this.kmipReadService = new KmipReadService(kmipServerStore, kmipClientStore);
  }
}

export type { KmipPermission } from "./models/kmip-client";
export { registerKmipRouter } from "./router/kmip-router";
export { registerKmipServerRegistrationRouter, registerKmipServerRouter } from "./router/kmip-server-router";
export { registerKmipSpecRouter } from "./router/kmip-spec-router";
export type { TKmipReadService } from "./services/kmip-read/service";
