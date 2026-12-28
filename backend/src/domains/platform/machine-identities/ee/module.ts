import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TActorGrantsService } from "@app/domains/platform/access-control/ce/module";
import { TGatewayAttachService, TGatewayReadService } from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";

import { KubernetesAuthStore } from "../ce/data-access/kubernetes-auth-store";
import { LdapAuthStore } from "../ce/data-access/ldap-auth-store";
import { OidcAuthStore } from "../ce/data-access/oidc-auth-store";
import { TFolderGrantPermissions } from "../ce/services/dependencies";
import { TemplateUrlGuard } from "./clients/template-url-guard/client";
import { AuthTemplateStore } from "./data-access/auth-template-store";
import { AuthTemplateService, TAuthTemplateService } from "./services/auth-templates/service";
import { TMachineIdentitiesEeStores } from "./services/dependencies";

export type TMachineIdentitiesEeDeps = {
  db: TDbClient;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  // Secrets' folder grants: a template edit checks edit-auth on each linked project identity. Secrets is built after
  // Machine Identities, so this module is built after it.
  folderGrantPermissions: TFolderGrantPermissions;
  actorGrantsService: TActorGrantsService;
  instanceConfigService: TInstanceConfigService;
  licenseService: TLicenseService;
  // Encrypts a template's fields, and the settings it copies into linked configs, under the org's data key.
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById" | "findPoolById">;
  gatewayAttachService: Pick<TGatewayAttachService, "assertIndividualGatewayAllowed">;
};

// Machine identity auth templates. Registered on MachineIdentitiesModule as its auth template resolver, so the
// Kubernetes, OIDC and LDAP methods can link a template.
export class MachineIdentitiesEeModule {
  readonly authTemplateService: TAuthTemplateService;

  constructor(deps: TMachineIdentitiesEeDeps) {
    const transactionRunner = new TransactionRunner<TMachineIdentitiesEeStores>(deps.db, (trx) => {
      const trxConnection = singleStoreConnection(trx);
      return {
        authTemplateStore: new AuthTemplateStore(trxConnection),
        kubernetesAuthStore: new KubernetesAuthStore(trxConnection),
        oidcAuthStore: new OidcAuthStore(trxConnection),
        ldapAuthStore: new LdapAuthStore(trxConnection)
      };
    });
    this.authTemplateService = new AuthTemplateService(
      transactionRunner,
      new AuthTemplateStore(poolStoreConnection(deps.db)),
      new TemplateUrlGuard(),
      deps.orgPermissionService,
      deps.projectPermissionService,
      deps.folderGrantPermissions,
      deps.actorGrantsService,
      deps.instanceConfigService,
      deps.licenseService,
      deps.kmsDataKeyService,
      deps.gatewayReadService,
      deps.gatewayAttachService
    );
  }
}

export { registerIdentityTemplateRouter } from "./router/identity-template-router";
export type { TIdentityTemplateRouterDeps } from "./router/types";
export type { TAuthTemplateService } from "./services/auth-templates/service";
