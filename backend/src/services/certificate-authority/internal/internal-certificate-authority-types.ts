import * as x509 from "@peculiar/x509";
import { Knex } from "knex";
import { z } from "zod";

import { TCertificates } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { AWSRegion } from "@app/domains/platform/app-connections/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { AuditLogInfo, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TCertificateAuthorityCrlDALFactory } from "@app/ee/services/certificate-authority-crl/certificate-authority-crl-dal";
import { TCertificateAuthorityCrossSignedCertDALFactory } from "@app/ee/services/certificate-authority-cross-signed-cert/certificate-authority-cross-signed-cert-dal";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { TActorInput } from "@app/lib/types";
import { TResolvedCustomExtension } from "@app/services/certificate-common/certificate-extension-fns";
import { TAltNameEntry } from "@app/services/certificate-v3/certificate-v3-types";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import {
  CertExtendedKeyUsage,
  CertKeyAlgorithm,
  CertKeyUsage,
  CertSignatureAlgorithm
} from "@app/services/certificate/certificate-types";
import { CertKeySource } from "@app/services/signer/signer-enums";

import type { TCaKeySourceServiceFactory } from "../ca-key-source/ca-key-source-service";
import { TCertificateAuthorityCertDALFactory } from "../certificate-authority-cert-dal";
import { TCertificateAuthorityDALFactory } from "../certificate-authority-dal";
import {
  CaCrlRegenerationTrigger,
  CaRenewalType,
  CaStatus,
  CaType,
  InternalCaType
} from "../certificate-authority-enums";
import { TCertificateAuthoritySecretDALFactory } from "../certificate-authority-secret-dal";
import {
  CreateInternalCertificateAuthoritySchema,
  InternalCertificateAuthoritySchema,
  UpdateInternalCertificateAuthoritySchema
} from "./internal-certificate-authority-schemas";

export type TInternalCertificateAuthority = z.infer<typeof InternalCertificateAuthoritySchema>;

export type TInternalCertificateAuthorityInput = z.infer<typeof CreateInternalCertificateAuthoritySchema>;

export type TCreateInternalCertificateAuthorityDTO = z.infer<typeof CreateInternalCertificateAuthoritySchema>;

export type TUpdateInternalCertificateAuthorityDTO = z.infer<typeof UpdateInternalCertificateAuthoritySchema>;

export type TCreateCaDTO =
  | {
      isInternal: true;
      projectId: string;
      creatorActor: TActorContext;
      type: InternalCaType;
      friendlyName?: string;
      name?: string;
      commonName: string;
      organization: string;
      ou: string;
      country: string;
      province: string;
      locality: string;
      notBefore?: string;
      notAfter?: string;
      maxPathLength?: number | null;
      keyAlgorithm: CertKeyAlgorithm;
      keySource?: CertKeySource;
      hsmConnectorId?: string;
      appConnectionId?: string;
      region?: AWSRegion;
      crlDistributionPointUrls?: string[];
      disableManagedCrlDistributionPointUrl?: boolean;
      isOcspEnabled?: boolean;
      crlValidityDays?: number;
      hasDeleteProtection?: boolean;
    }
  | ({
      isInternal: false;
      projectId?: string;
      projectSlug?: string;
      type: InternalCaType;
      friendlyName?: string;
      name?: string;
      commonName: string;
      organization: string;
      ou: string;
      country: string;
      province: string;
      locality: string;
      notBefore?: string;
      notAfter?: string;
      maxPathLength?: number | null;
      keyAlgorithm: CertKeyAlgorithm;
      crlDistributionPointUrls?: string[];
      disableManagedCrlDistributionPointUrl?: boolean;
      isOcspEnabled?: boolean;
      crlValidityDays?: number;
      hasDeleteProtection?: boolean;
    } & TActorInput);

export type TGetCaDTO = {
  caId: string;
} & TActorInput;

export type TUpdateCaDTO =
  | {
      isInternal: true;
      caId: string;
      name?: string;
      status?: CaStatus;
      crlDistributionPointUrls?: string[];
      disableManagedCrlDistributionPointUrl?: boolean;
      isOcspEnabled?: boolean;
      crlValidityDays?: number;
      hasDeleteProtection?: boolean;
    }
  | ({
      isInternal: false;
      caId: string;
      name?: string;
      status?: CaStatus;
      crlDistributionPointUrls?: string[];
      disableManagedCrlDistributionPointUrl?: boolean;
      isOcspEnabled?: boolean;
      crlValidityDays?: number;
      hasDeleteProtection?: boolean;
    } & TActorInput);

export type TDeleteCaDTO = {
  caId: string;
} & TActorInput;

export type TGenerateRootCaCertificateDTO = {
  caId: string;
  notBefore: string;
  notAfter: string;
  maxPathLength?: number | null;
} & TActorInput;

export type TGetCaCsrDTO = {
  isInternal?: boolean;
  maxPathLength?: number;
} & (
  | {
      isInternal: true;
      caId: string;
      actor?: undefined;
    }
  | ({
      isInternal?: false;
      caId: string;
    } & TActorInput)
);

export type TRenewCaCertDTO =
  | {
      isInternal: true;
      caId: string;
      notAfter: string;
      type?: CaRenewalType;
      actor?: undefined;
    }
  | ({
      isInternal?: false;
      caId: string;
      notAfter: string;
      type: CaRenewalType;
    } & TActorInput);

export type TGetCaCertsDTO = {
  caId: string;
} & TActorInput;

export type TGetCaCertDTO = {
  caId: string;
} & TActorInput;

export type TGetCaCertByIdDTO = {
  caId: string;
  certId: string;
} & TActorInput;

export type TSignIntermediateDTO = {
  isInternal?: boolean;
} & (
  | {
      isInternal: true;
      caId: string;
      csr: string;
      notBefore?: string;
      notAfter: string;
      maxPathLength: number;
      readFrom?: ReadFrom;
      actor?: undefined;
    }
  | ({
      isInternal?: false;
      caId: string;
      csr: string;
      notBefore?: string;
      notAfter: string;
      maxPathLength: number;
    } & TActorInput)
);

export type TImportCertToCaDTO = {
  isInternal?: boolean;
  parentCaId?: string;
} & (
  | {
      isInternal: true;
      caId: string;
      certificate: string;
      certificateChain: string;
      parentCaId?: string | undefined;
      crlRegenerationTrigger?: CaCrlRegenerationTrigger;
      readFrom?: ReadFrom;
      actor?: undefined;
    }
  | ({
      isInternal?: false;
      caId: string;
      certificate: string;
      certificateChain: string;
      parentCaId?: string;
    } & TActorInput)
);

export type TBasicConstraints = {
  isCA: boolean;
  pathLength?: number;
} | null;

type TIssueCertFromCaBaseDTO = {
  caId?: string;
  certificateTemplateId?: string;
  pkiCollectionId?: string;
  friendlyName?: string;
  commonName: string;
  altNames: string;
  altNameEntries?: TAltNameEntry[];
  ttl: string;
  notBefore?: string;
  notAfter?: string;
  keyUsages?: CertKeyUsage[];
  extendedKeyUsages?: CertExtendedKeyUsage[];
  signatureAlgorithm?: CertSignatureAlgorithm;
  keyAlgorithm?: CertKeyAlgorithm;
  isFromProfile?: boolean;
  profileId?: string;
  basicConstraints?: TBasicConstraints;
  pathLength?: number | null;
  organization?: string;
  country?: string;
  state?: string;
  locality?: string;
  ou?: string;
  domainComponents?: string[];
  customExtensions?: TResolvedCustomExtension[];
  // Runs inside the transaction that writes the certificate rows; throwing rolls the certificate back.
  onPersisted?: (cert: TCertificates, tx: Knex) => Promise<void>;
  enforceCertificateQuota?: boolean;
};

export type TIssueCertFromCaDTO =
  | (TIssueCertFromCaBaseDTO & {
      internal: true;
      actor?: undefined;
    })
  | (TIssueCertFromCaBaseDTO & {
      internal?: false;
    } & TActorInput);

export type TSignCertFromCaDTO =
  | {
      isInternal: true;
      caId?: string;
      csr: string;
      certificateTemplateId?: string;
      pkiCollectionId?: string;
      friendlyName?: string;
      commonName?: string;
      altNames?: string;
      altNameEntries?: TAltNameEntry[];
      ttl?: string;
      notBefore?: string;
      notAfter?: string;
      keyUsages?: CertKeyUsage[];
      extendedKeyUsages?: CertExtendedKeyUsage[];
      signatureAlgorithm?: string;
      keyAlgorithm?: string;
      isFromProfile?: boolean;
      profileId?: string;
      basicConstraints?: TBasicConstraints;
      pathLength?: number | null;
      subjectOverride?: x509.Name;
      customExtensions?: TResolvedCustomExtension[];
      hideCaName?: boolean;
      /**
       * Runs inside the same transaction that writes the certificate rows, after they are created
       * but before it commits. Use this to record caller-side bookkeeping (profile linkage,
       * certificate request status, metadata) atomically with the certificate itself, without
       * having to hold a transaction open across the CA key access and signing that precede it.
       * Throwing from here rolls the certificate back.
       */
      onPersisted?: (cert: TCertificates, tx: Knex) => Promise<void>;
    }
  | ({
      isInternal: false;
      caId?: string;
      csr: string;
      certificateTemplateId?: string;
      pkiCollectionId?: string;
      friendlyName?: string;
      commonName?: string;
      altNames: string;
      ttl: string;
      notBefore?: string;
      notAfter?: string;
      keyUsages?: CertKeyUsage[];
      extendedKeyUsages?: CertExtendedKeyUsage[];
      signatureAlgorithm?: string;
      keyAlgorithm?: string;
      isFromProfile?: boolean;
      profileId?: string;
      basicConstraints?: TBasicConstraints;
      pathLength?: number | null;
      subjectOverride?: x509.Name;
      customExtensions?: TResolvedCustomExtension[];
      /** See the `onPersisted` note on the internal variant above. */
      onPersisted?: (cert: TCertificates, tx: Knex) => Promise<void>;
      enforceCertificateQuota?: boolean;
    } & TActorInput);

export type TGetCaCertificateTemplatesDTO = {
  caId: string;
} & TActorInput;

export type TDNParts = {
  commonName?: string;
  organization?: string;
  ou?: string;
  country?: string;
  province?: string;
  locality?: string;
  domainComponents?: string[];
};

export type TGetCaCredentialsDTO = {
  caId: string;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa">;
  certificateAuthoritySecretDAL: Pick<TCertificateAuthoritySecretDALFactory, "findOne">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  signatureAlgorithm?: RsaHashedImportParams | EcKeyImportParams;
  prefetched?: {
    ca?: Awaited<ReturnType<TCertificateAuthorityDALFactory["findByIdWithAssociatedCa"]>>;
    caSecret?: Awaited<ReturnType<TCertificateAuthoritySecretDALFactory["findOne"]>>;
    kmsKeyId?: string;
  };
};

export type TGetCaSignerDTO = {
  caId: string;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa">;
  certificateAuthoritySecretDAL: Pick<TCertificateAuthoritySecretDALFactory, "findOne">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  caKeySourceService: Pick<TCaKeySourceServiceFactory, "buildSigner">;
  signatureAlgorithm?: RsaHashedImportParams | EcKeyImportParams;
  prefetched?: TGetCaCredentialsDTO["prefetched"];
};

export type TGetCaCertChainsDTO = {
  caId: string;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById">;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "find">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
};

export type TGetCaCertChainDTO = {
  caCertId: string;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById">;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  tx?: Knex;
};

export type TGetActiveCaCertificateDTO = {
  internalCa: { dn: string; activeCaCertId?: string | null };
  kmsId: string;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "findById">;
  kmsKeyService: TKmsKeyService;
  tx?: Knex;
};

export type TBuildIssuedCertificateChainDTO = {
  caId: string;
  caCert: string;
  caCertChain: string;
  projectId: string;
  certificateAuthorityCrossSignedCertDAL: Pick<
    TCertificateAuthorityCrossSignedCertDALFactory,
    "findValidInCaHierarchy"
  >;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
};

export type TRebuildCaCrlDTO = {
  caId: string;
  trigger: CaCrlRegenerationTrigger;
  auditLogInfo?: AuditLogInfo;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa">;
  certificateAuthorityCrlDAL: Pick<TCertificateAuthorityCrlDALFactory, "findOne" | "update" | "primaryNode">;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "findById">;
  certificateAuthoritySecretDAL: Pick<TCertificateAuthoritySecretDALFactory, "findOne">;
  certificateDAL: Pick<TCertificateDALFactory, "find" | "primaryNode">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  caKeySourceService: Pick<TCaKeySourceServiceFactory, "buildSigner">;
  keyStore: Pick<TKeyStoreFactory, "acquireLock">;
};

export type TOrderCertificateForSubscriberDTO = {
  subscriberId: string;
  caType: CaType;
};

export type TIssueCertWithTemplateDTO = {
  commonName: string;
  altNames: string;
  ttl: string;
  notBefore?: string;
  notAfter?: string;
  keyUsages?: CertKeyUsage[];
  extendedKeyUsages?: CertExtendedKeyUsage[];
};

type TCaReference = {
  id: string;
  projectId: string;
  dn: string;
};

export type TIssueCertFromCaResponse = {
  certificate: string;
  certificateChain: string;
  issuingCaCertificate: string;
  privateKey: string;
  serialNumber: string;
  certificateId: string;
  ca: TCaReference;
  commonName: string;
};
