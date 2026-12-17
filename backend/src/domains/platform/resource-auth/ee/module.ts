import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import type { TEnvConfig } from "@app/lib/config/env";

import { TResourceAuthMethodService, TResourceLoginService, TResourceTokenService } from "../ce/services/dependencies";
import { AccessTokenSigner } from "./clients/access-token/signer";
import { AwsStsClient } from "./clients/aws-sts/client";
import { GcpTokenClient } from "./clients/gcp/client";
import { KubernetesClient } from "./clients/kubernetes/client";
import { EnrollmentTokenStore } from "./data-access/enrollment-token-store";
import { LegacyIdentityNameStore } from "./data-access/legacy-identity-name-store";
import { ResourceAuthBindingStore } from "./data-access/resource-auth-binding-store";
import { TResourceAuthStores } from "./services/dependencies";
import { ResourceAuthMethodService } from "./services/resource-auth-method/service";
import { ResourceLoginService } from "./services/resource-login/service";
import { ResourceTokenService } from "./services/resource-token/service";

export type TResourceAuthEeDeps = {
  db: TDbClient;
  kmsDataKeyService: TKmsDataKeyService;
  envConfig: Pick<TEnvConfig, "AUTH_SECRET">;
};

export class ResourceAuthEeModule {
  readonly resourceAuthMethodService: TResourceAuthMethodService;

  readonly resourceLoginService: TResourceLoginService;

  readonly resourceTokenService: TResourceTokenService;

  constructor({ db, kmsDataKeyService, envConfig }: TResourceAuthEeDeps) {
    const connection = poolStoreConnection(db);
    const resourceAuthBindingStore = new ResourceAuthBindingStore(connection);
    const enrollmentTokenStore = new EnrollmentTokenStore(connection);
    const legacyIdentityNameStore = new LegacyIdentityNameStore(connection);
    const transactionRunner = new TransactionRunner<TResourceAuthStores>(db, (trx, locks) => {
      const trxConnection = singleStoreConnection(trx);
      return {
        resourceAuthBindingStore: new ResourceAuthBindingStore(trxConnection),
        enrollmentTokenStore: new EnrollmentTokenStore(trxConnection),
        locks
      };
    });
    const kubernetesClient = new KubernetesClient();

    this.resourceAuthMethodService = new ResourceAuthMethodService(
      transactionRunner,
      resourceAuthBindingStore,
      enrollmentTokenStore,
      legacyIdentityNameStore,
      kmsDataKeyService,
      kubernetesClient
    );
    this.resourceLoginService = new ResourceLoginService(
      resourceAuthBindingStore,
      enrollmentTokenStore,
      kmsDataKeyService,
      new AwsStsClient(),
      new GcpTokenClient(),
      kubernetesClient
    );
    this.resourceTokenService = new ResourceTokenService(
      transactionRunner,
      new AccessTokenSigner(envConfig.AUTH_SECRET)
    );
  }
}
