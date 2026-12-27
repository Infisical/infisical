import type { TKmsPermissionService } from "@app/domains/kms/kms/ce/module";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import type { TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";

import { PublicJwksCache } from "./data-access/public-jwks-cache";
import { CmekCryptoService, TCmekCryptoService } from "./services/cmek-crypto/service";
import { CmekKeysService, TCmekKeysService } from "./services/cmek-keys/service";

export { registerCmekCryptoRouter } from "./router/cmek-crypto-router";
export { registerCmekKeysRouter } from "./router/cmek-keys-router";
export type { TCmekCryptoRouterDeps, TCmekKeysRouterDeps } from "./router/types";
export type { TCmekCryptoService } from "./services/cmek-crypto/service";
export type { TCmekKeysService } from "./services/cmek-keys/service";

export type TCmekDeps = {
  keyStore: TDomainKeyStore;
  kmsKeyService: TKmsKeyService;
  kmsPermissionService: TKmsPermissionService;
  licenseService: TLicenseService;
};

// Customer managed keys: the KMS product's keys and what users do with them. KMS Core owns the rows and the material.
export class CmekModule {
  readonly cmekKeysService: TCmekKeysService;

  readonly cmekCryptoService: TCmekCryptoService;

  constructor({ keyStore, kmsKeyService, kmsPermissionService, licenseService }: TCmekDeps) {
    this.cmekKeysService = new CmekKeysService(
      kmsKeyService,
      kmsPermissionService,
      licenseService,
      new PublicJwksCache(keyStore)
    );
    this.cmekCryptoService = new CmekCryptoService(kmsKeyService, kmsPermissionService);
  }
}
