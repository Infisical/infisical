import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TActorInput } from "@app/lib/types";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";

import {
  THoneyTokenConfigRecord,
  THoneyTokenConfigWithDecrypted
} from "../honey-token/aws/honey-token-aws-config-types";
import {
  THoneyTokenConfigByType,
  THoneyTokenConfigType,
  THoneyTokenTestConnectionResponseByType
} from "../honey-token/honey-token-provider-types";
import { THoneyTokenConfigDALFactory } from "./honey-token-config-dal";

export type THoneyTokenConfigServiceFactoryDep = {
  honeyTokenConfigDAL: THoneyTokenConfigDALFactory;
  orgPermissionService: TOrgPermissionService;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  licenseService: TLicenseService;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
};

export type THoneyTokenConfigProviderUpsertInput<T extends THoneyTokenConfigType = THoneyTokenConfigType> = {
  orgId: string;
  connectionId: string;
  config: THoneyTokenConfigByType[T];
};

export type THoneyTokenConfigProviderTestConnectionInput = {
  orgId: string;
};

export type THoneyTokenConfigProviderGetConfigInput = {
  orgId: string;
};

export type THoneyTokenConfigProvider<T extends THoneyTokenConfigType = THoneyTokenConfigType> = {
  upsertConfig: (input: THoneyTokenConfigProviderUpsertInput<T>) => Promise<THoneyTokenConfigRecord>;
  testConnection: (
    input: THoneyTokenConfigProviderTestConnectionInput
  ) => Promise<THoneyTokenTestConnectionResponseByType[T]>;
  getConfig: (input: THoneyTokenConfigProviderGetConfigInput) => Promise<THoneyTokenConfigWithDecrypted | undefined>;
};

export type THoneyTokenConfigServiceUpsertInput<T extends THoneyTokenConfigType = THoneyTokenConfigType> =
  TActorInput & {
    type: T;
    connectionId: string;
    config: THoneyTokenConfigByType[T];
  };

export type THoneyTokenConfigServiceTypeInput<T extends THoneyTokenConfigType = THoneyTokenConfigType> = TActorInput & {
  type: T;
};
