import { z } from "zod";

import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { TQueueServiceFactory } from "@app/queue";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { TCertificateSecretDALFactory } from "@app/services/certificate/certificate-secret-dal";

import { TCertificateAuthorityDALFactory } from "../certificate-authority-dal";
import { TDnsZoneLookupDeps } from "../dns-providers/dns-txt-records";
import { TExternalCaDnsZone } from "../dns-providers/external-ca-dns-zones";
import { TExternalCertificateAuthorityDALFactory } from "../external-certificate-authority-dal";
import { TZeroSslValidityDays } from "./zerossl-certificate-authority-enums";
import {
  CreateZeroSslCertificateAuthoritySchema,
  UpdateZeroSslCertificateAuthoritySchema,
  ZeroSslCertificateAuthoritySchema,
  ZeroSslCertificateRequestMetadataSchema,
  ZeroSslDcvRecordSchema
} from "./zerossl-certificate-authority-schemas";

export type TZeroSslDnsZone = TExternalCaDnsZone;

export type TZeroSslDcvRecord = z.infer<typeof ZeroSslDcvRecordSchema>;

export type TZeroSslCertificateAuthority = z.infer<typeof ZeroSslCertificateAuthoritySchema>;

export type TCreateZeroSslCertificateAuthorityDTO = z.infer<typeof CreateZeroSslCertificateAuthoritySchema>;

export type TUpdateZeroSslCertificateAuthorityDTO = z.infer<typeof UpdateZeroSslCertificateAuthoritySchema>;

export type TZeroSslCertificateRequestMetadata = z.infer<typeof ZeroSslCertificateRequestMetadataSchema>;

export type TZeroSslCertificateAuthorityFnsDeps = Omit<TDnsZoneLookupDeps, "appConnectionDAL" | "kmsDataKeyService"> & {
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "findExistingIdsForKeyShare" | "update">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  certificateAuthorityDAL: Pick<
    TCertificateAuthorityDALFactory,
    "create" | "transaction" | "findByIdWithAssociatedCa" | "updateById" | "findWithAssociatedCa" | "findById"
  >;
  externalCertificateAuthorityDAL: Pick<
    TExternalCertificateAuthorityDALFactory,
    "create" | "update" | "findExternalCaConfigurationForUpdate"
  >;
  certificateDAL: Pick<
    TCertificateDALFactory,
    "create" | "findById" | "findOne" | "findOneLiveFirst" | "updateById" | "transaction"
  >;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "create">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "create">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  keyStore: Pick<TKeyStoreFactory, "acquireLock">;
  queueService: Pick<TQueueServiceFactory, "queue">;
};

export type TZeroSslCreateCertificateRequest = {
  certificate_domains: string;
  certificate_csr: string;
  certificate_validity_days: TZeroSslValidityDays;
  strict_domains: 1;
};

export type TZeroSslValidationOtherMethod = {
  file_validation_url_http?: string;
  file_validation_url_https?: string;
  file_validation_content?: string[];
  cname_validation_p1?: string;
  cname_validation_p2?: string;
};

export type TZeroSslCertificateResponse = {
  id: string;
  type?: string | number;
  common_name?: string;
  additional_domains?: string;
  created?: string;
  expires?: string | null;
  status: string;
  validation_type?: string | null;
  brand_validation?: boolean | null;
  validation?: {
    email_validation?: Record<string, string[]>;
    other_methods?: Record<string, TZeroSslValidationOtherMethod>;
  };
};

export type TZeroSslDownloadCertificateResponse = {
  "certificate.crt"?: string;
  "ca_bundle.crt"?: string;
};

export type TZeroSslActionResponse = {
  success?: number | boolean;
};
