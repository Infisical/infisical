import * as x509 from "@peculiar/x509";
import { Knex } from "knex";

import { ProjectType, ResourceType } from "@app/db/schemas";
import {
  ApplicationCertificatePermissionActions,
  ApplicationPermissionActions,
  ApplicationPermissionSub,
  PkiResourcePermissionActions,
  PkiResourcePermissionSub,
  TApplicationPermissionService,
  TPkiResourcePermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import type { TPkiResourceAccessService } from "@app/services/pki-resource-access/pki-resource-access-service";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  ProjectPermissionCertificateActions,
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import {
  assertProfileCaSupportsMicrosoftAutoenrollment,
  describeApplicationList,
  loadTemplateSigningCa
} from "@app/ee/services/microsoft-autoenrollment/microsoft-autoenrollment-fns";
import { findTemplatePolicyProblem } from "@app/ee/services/microsoft-autoenrollment/microsoft-autoenrollment-template-fns";
import { buildUrl } from "@app/ee/services/pki-acme/pki-acme-fns";
import { ScepChallengeType } from "@app/ee/services/pki-scep/challenge";
import { TScepDynamicChallengeDALFactory } from "@app/ee/services/pki-scep/pki-scep-dynamic-challenge-dal";
import {
  assertCaSupportsScep,
  generateAndEncryptScepRaCertificate,
  resolveScepRaSigning
} from "@app/ee/services/pki-scep/pki-scep-fns";
import { ActorType } from "@app/lib/auth/actor-types";
import { getProcessedPermissionRules } from "@app/lib/casl/permission-filter-utils";
import { extractX509CertFromChain } from "@app/lib/certificates/extract-certificate";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto/cryptography";
import { isPqcAlgorithm } from "@app/lib/crypto/pqc";
import { BadRequestError, ConflictError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";

import type { TCaKeySourceServiceFactory } from "../certificate-authority/ca-key-source/ca-key-source-service";
import { TCertificateAuthorityCertDALFactory } from "../certificate-authority/certificate-authority-cert-dal";
import { TCertificateAuthorityDALFactory } from "../certificate-authority/certificate-authority-dal";
import { CaCapability, CaType } from "../certificate-authority/certificate-authority-enums";
import { caNotFoundError } from "../certificate-authority/certificate-authority-errors";
import {
  caRequiresApiEnrollment,
  caSupportsCapability,
  CERTIFICATE_AUTHORITIES_TYPE_MAP
} from "../certificate-authority/certificate-authority-maps";
import { TCertificateAuthoritySecretDALFactory } from "../certificate-authority/certificate-authority-secret-dal";
import { TExternalCertificateAuthorityDALFactory } from "../certificate-authority/external-certificate-authority-dal";
import {
  MAX_CUSTOM_EXTENSIONS_PER_AWS_PCA_PROFILE,
  MAX_CUSTOM_EXTENSIONS_PER_PROFILE
} from "../certificate-common/certificate-constants";
import {
  describeReservedExtensionOid,
  isReservedExtensionOid,
  resolveCustomExtensions,
  TCustomExtensionRule
} from "../certificate-common/certificate-extension-fns";
import { toAsciiDomainComponents, toAsciiSans } from "../certificate-common/certificate-idn-fns";
import {
  assertProfileDefaultSignatureAlgorithmCompatibleWithCaKey,
  assertSelfSignedSignatureMatchesKey,
  resolveIssuedKeyAlgorithm
} from "../certificate-common/certificate-issuance-utils";
import { assertKeyIssuable } from "../certificate-common/certificate-utils";
import { TCertificatePolicyDALFactory } from "../certificate-policy/certificate-policy-dal";
import {
  certificatePolicyNotFoundError,
  describeUnsupportedCommonNameDefaultSans
} from "../certificate-policy/certificate-policy-fns";
import { TCertificatePolicyServiceFactory } from "../certificate-policy/certificate-policy-service";
import { TCertificatePolicy, TCertificateRequest } from "../certificate-policy/certificate-policy-types";
import { applyCommonNameDefaultSan, getFixedDefaultSubjectAltNames } from "../certificate-v3/certificate-v3-fns";
import { TCertificateBodyDALFactory } from "../certificate/certificate-body-dal";
import { getCertificateCredentials, isCertChainValid } from "../certificate/certificate-fns";
import { TCertificateSecretDALFactory } from "../certificate/certificate-secret-dal";
import { CertKeyAlgorithm, CertSignatureAlgorithm, CertStatus } from "../certificate/certificate-types";
import { TAcmeEnrollmentConfigDALFactory } from "../enrollment-config/acme-enrollment-config-dal";
import { TApiEnrollmentConfigDALFactory } from "../enrollment-config/api-enrollment-config-dal";
import {
  TAcmeConfigData,
  TApiConfigData,
  TEstConfigData,
  TScepConfigData
} from "../enrollment-config/enrollment-config-types";
import { TEstEnrollmentConfigDALFactory } from "../enrollment-config/est-enrollment-config-dal";
import { TScepEnrollmentConfigDALFactory } from "../enrollment-config/scep-enrollment-config-dal";
import { TPkiApplicationProfileDALFactory } from "../pki-application/pki-application-profile-dal";
import { TResourceMetadataDALFactory } from "../resource-metadata/resource-metadata-dal";
import { TCertificateProfileDALFactory } from "./certificate-profile-dal";
import {
  certificateProfileNotFoundError,
  enrollmentTypeMismatchError,
  profileDefaultsViolationError
} from "./certificate-profile-errors";
import {
  EnrollmentType,
  IssuerType,
  TCertificateProfile,
  TCertificateProfileCertificate,
  TCertificateProfileDefaults,
  TCertificateProfileInsert,
  TCertificateProfileUpdate,
  TCertificateProfileWithConfigs
} from "./certificate-profile-types";

const validateIssuerTypeConstraints = (
  issuerType: IssuerType,
  enrollmentType: EnrollmentType,
  caId: string | null,
  existingCaId?: string | null
) => {
  const isUpdate = existingCaId !== undefined;
  if (issuerType === IssuerType.CA) {
    if (!caId && !existingCaId) {
      throw new ForbiddenRequestError({
        message: isUpdate
          ? "Issuer type 'ca' requires a certificate authority, and this profile has none. A certificate authority can't be added on update, so keep issuer type 'self-signed', or create a new profile with issuer type 'ca'."
          : "Issuer type 'ca' requires a certificate authority. Set caId to one of your organization's certificate authorities, or use issuer type 'self-signed'."
      });
    }
  }

  if (issuerType === IssuerType.SELF_SIGNED) {
    if (caId) {
      throw new ForbiddenRequestError({
        message: isUpdate
          ? "Issuer type 'self-signed' cannot have a certificate authority, and this profile has one. A certificate authority can't be removed on update, so keep issuer type 'ca', or create a new profile with issuer type 'self-signed'."
          : "Issuer type 'self-signed' cannot have a certificate authority. Remove caId, or use issuer type 'ca'."
      });
    }
    if (enrollmentType !== EnrollmentType.API) {
      throw new ForbiddenRequestError({
        message: `Issuer type 'self-signed' only supports API enrollment, but the profile uses '${enrollmentType}' enrollment. Use API enrollment, or issuer type 'ca'.`
      });
    }
  }
};

const withPolicyRequiredKeyUsages = (
  keyUsages: string[] | undefined,
  policy: Pick<TCertificatePolicy, "keyUsages"> | null | undefined
) => {
  const required = policy?.keyUsages?.required ?? [];
  return required.length ? Array.from(new Set([...(keyUsages ?? []), ...required])) : keyUsages;
};

/**
 * A default the issuing CA cannot sign is worse than an invalid request: it is stored, and then every
 * request that omits a signature algorithm inherits it and fails at issuance.
 */
const validateDefaultsAgainstCa = async (
  {
    signatureAlgorithm,
    keyAlgorithm,
    keyUsages,
    usesScep
  }: {
    signatureAlgorithm?: string;
    keyAlgorithm?: string;
    keyUsages?: string[];
    usesScep: boolean;
  },
  caId: string | null | undefined,
  {
    certificateAuthorityDAL,
    ...scepChainDeps
  }: {
    certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById" | "findByIdWithAssociatedCa">;
    certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "findById">;
    kmsDataKeyService: TKmsDataKeyService;
    kmsKeyService: TKmsKeyService;
  }
) => {
  const explicitKeyUsages = keyAlgorithm ? keyUsages : undefined;
  if (!caId) {
    const issuedKeyAlgorithm = resolveIssuedKeyAlgorithm({ keyAlgorithm, signatureAlgorithm, isSelfSigned: true });
    assertKeyIssuable({
      keyAlgorithm: issuedKeyAlgorithm,
      keyUsages: issuedKeyAlgorithm ? keyUsages : undefined,
      isSelfSigned: true
    });
    assertSelfSignedSignatureMatchesKey(signatureAlgorithm, keyAlgorithm);
    return;
  }
  if (!signatureAlgorithm && !(keyAlgorithm && isPqcAlgorithm(keyAlgorithm)) && !usesScep) return;

  const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
  if (!ca) throw caNotFoundError(caId);
  const caKeyAlgorithm = ca.internalCa?.keyAlgorithm;

  assertKeyIssuable({ caName: ca.name, caKeyAlgorithm, keyAlgorithm, keyUsages: explicitKeyUsages });
  if (usesScep) await assertCaSupportsScep(ca, { certificateAuthorityDAL, ...scepChainDeps });

  // External CAs pick their own signing key, so there is nothing to check against here.
  if (!signatureAlgorithm || !caKeyAlgorithm) return;

  assertProfileDefaultSignatureAlgorithmCompatibleWithCaKey(signatureAlgorithm, caKeyAlgorithm);
};

const validateTemplateByExternalCaType = (
  externalCaType: CaType | undefined,
  externalConfigs: Record<string, unknown> | null | undefined
) => {
  if (!externalCaType) return;

  switch (externalCaType) {
    case CaType.AZURE_AD_CS:
      if (!externalConfigs?.template || typeof externalConfigs.template !== "string") {
        throw new ForbiddenRequestError({
          message:
            "Azure AD CS certificate authorities require an AD CS certificate template. Set externalConfigs.template to the template name on the Azure AD CS server."
        });
      }
      break;
    case CaType.ADCS:
      if (!externalConfigs?.template || typeof externalConfigs.template !== "string") {
        throw new ForbiddenRequestError({
          message:
            "Active Directory Certificate Services certificate authorities require an AD CS certificate template. Set externalConfigs.template to the template name on the AD CS server."
        });
      }
      break;
    default:
      break;
  }
};

const validateApiOnlyEnrollmentType = async (
  caId: string | null | undefined,
  enrollmentType: EnrollmentType,
  externalCertificateAuthorityDAL: Pick<TExternalCertificateAuthorityDALFactory, "findOne">
) => {
  if (!caId) return;
  const externalCa = await externalCertificateAuthorityDAL.findOne({ caId });
  const caType = externalCa?.type as CaType | undefined;
  if (!caType || !caRequiresApiEnrollment(caType) || enrollmentType === EnrollmentType.API) return;
  const caName =
    caType === CaType.AWS_ACM_PUBLIC_CA ? "AWS Certificate Manager" : CERTIFICATE_AUTHORITIES_TYPE_MAP[caType];
  throw new ForbiddenRequestError({
    message: `${caName} certificate authorities only support API enrollment, but the profile uses '${enrollmentType}' enrollment. Use API enrollment.`
  });
};

const validateCaProjectMatch = async (
  caId: string | null | undefined,
  projectId: string,
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById">
) => {
  if (!caId) return;
  const ca = await certificateAuthorityDAL.findById(caId);
  if (!ca || ca.projectId !== projectId) {
    throw caNotFoundError(caId);
  }
};

const validateExternalConfigs = async (
  externalConfigs: Record<string, unknown> | null | undefined,
  caId: string | null,
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById">,
  externalCertificateAuthorityDAL: Pick<TExternalCertificateAuthorityDALFactory, "findOne">,
  isUpdate = false
) => {
  if (!externalConfigs) return;

  if (!caId) {
    throw new ForbiddenRequestError({
      message: isUpdate
        ? "externalConfigs can only be set when the profile has a certificate authority, and this profile has none. Remove externalConfigs."
        : "externalConfigs can only be set when the profile has a certificate authority. Set caId, or remove externalConfigs."
    });
  }

  const ca = await certificateAuthorityDAL.findById(caId);
  if (!ca) {
    throw caNotFoundError(caId);
  }

  const externalCa = await externalCertificateAuthorityDAL.findOne({ caId });

  if (!externalCa) {
    throw new ForbiddenRequestError({
      message:
        "externalConfigs can only be set for external certificate authorities, and this profile uses an internal one. Remove externalConfigs."
    });
  }

  validateTemplateByExternalCaType(externalCa.type as CaType, externalConfigs);
};

export const generateAndEncryptAcmeEabSecret = async (
  projectId: string,
  kmsDataKeyService: TKmsDataKeyService,
  kmsKeyService: TKmsKeyService
) => {
  try {
    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(projectId);

    const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({
      kmsId: certificateManagerKmsId
    });

    const appCfg = getConfig();
    const secret = crypto.randomBytes(32).toString("hex");
    const secretHash = await crypto.hashing().createHash(secret, appCfg.SALT_ROUNDS);

    const { cipherTextBlob } = await kmsEncryptor({
      plainText: Buffer.from(secretHash)
    });

    return { encryptedEabSecret: cipherTextBlob };
  } catch (error) {
    throw new BadRequestError({ message: `Failed to generate ACME EAB secret: ${(error as Error).message}` });
  }
};

export const validateAndEncryptPemCaChain = async (
  caChain: string,
  projectId: string,
  kmsDataKeyService: TKmsDataKeyService,
  kmsKeyService: TKmsKeyService
) => {
  try {
    const certificates = extractX509CertFromChain(caChain)?.map((cert) => new x509.X509Certificate(cert));

    if (!certificates || certificates.length === 0) {
      throw new BadRequestError({ message: "Failed to parse certificate chain" });
    }

    if (!(await isCertChainValid(certificates))) {
      throw new BadRequestError({ message: "Invalid certificate chain" });
    }

    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(projectId);

    const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({
      kmsId: certificateManagerKmsId
    });

    const { cipherTextBlob } = await kmsEncryptor({
      plainText: Buffer.from(caChain)
    });

    return { encryptedCaChain: cipherTextBlob };
  } catch (error) {
    throw new BadRequestError({ message: `Failed to process certificate chain: ${(error as Error).message}` });
  }
};

export const decryptCaChain = async (
  encryptedCaChain: Buffer,
  projectId: string,
  kmsDataKeyService: TKmsDataKeyService,
  kmsKeyService: TKmsKeyService
): Promise<string> => {
  try {
    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(projectId);

    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({
      kmsId: certificateManagerKmsId
    });

    const decryptedCaChain = await kmsDecryptor({
      cipherTextBlob: encryptedCaChain
    });

    return decryptedCaChain.toString();
  } catch (error) {
    throw new BadRequestError({ message: `Failed to decrypt certificate chain: ${(error as Error).message}` });
  }
};

export type TCertificateProfileCreateData = Omit<
  TCertificateProfileInsert,
  "enrollmentType" | "estConfigId" | "apiConfigId" | "acmeConfigId" | "scepConfigId"
> & {
  enrollmentType?: EnrollmentType;
  estConfig?: TEstConfigData;
  apiConfig?: TApiConfigData;
  acmeConfig?: TAcmeConfigData;
  scepConfig?: TScepConfigData;
};

type TCertificateProfileServiceFactoryDep = {
  certificateProfileDAL: TCertificateProfileDALFactory;
  certificatePolicyDAL: TCertificatePolicyDALFactory;
  certificatePolicyService: Pick<TCertificatePolicyServiceFactory, "validateRequestAgainstPolicy">;
  apiEnrollmentConfigDAL: TApiEnrollmentConfigDALFactory;
  estEnrollmentConfigDAL: TEstEnrollmentConfigDALFactory;
  acmeEnrollmentConfigDAL: TAcmeEnrollmentConfigDALFactory;
  scepEnrollmentConfigDAL: TScepEnrollmentConfigDALFactory;
  scepDynamicChallengeDAL: Pick<TScepDynamicChallengeDALFactory, "deleteByConfigId">;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "findOne">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "findOne">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById" | "findByIdWithAssociatedCa">;
  certificateAuthoritySecretDAL: Pick<TCertificateAuthoritySecretDALFactory, "findOne">;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "find" | "findById">;
  caKeySourceService: Pick<TCaKeySourceServiceFactory, "buildSigner">;
  externalCertificateAuthorityDAL: Pick<TExternalCertificateAuthorityDALFactory, "findById" | "findOne">;
  projectPermissionService: TProjectPermissionService;
  applicationPermissionService: TApplicationPermissionService;
  pkiResourcePermissionService?: TPkiResourcePermissionService;
  pkiResourceAccessService?: Pick<
    TPkiResourceAccessService,
    "grantCreatorFullAccess" | "deleteAllResourceGrants"
  >;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find">;
  pkiApplicationProfileDAL?: Pick<
    TPkiApplicationProfileDALFactory,
    "findOneByApplicationAndProfile" | "findByApplicationId" | "findAllByProfileId" | "primaryNode"
  >;
};

export type TCertificateProfileServiceFactory = ReturnType<typeof certificateProfileServiceFactory>;

const convertDalToService = (dalResult: Record<string, unknown>): TCertificateProfile => {
  let parsedExternalConfigs: Record<string, unknown> | null = null;
  if (dalResult.externalConfigs && typeof dalResult.externalConfigs === "string") {
    try {
      parsedExternalConfigs = JSON.parse(dalResult.externalConfigs) as Record<string, unknown>;
    } catch {
      parsedExternalConfigs = null;
    }
  } else if (dalResult.externalConfigs && typeof dalResult.externalConfigs === "object") {
    parsedExternalConfigs = dalResult.externalConfigs as Record<string, unknown>;
  }

  const parsedDefaults = (dalResult.defaults as TCertificateProfileDefaults) ?? null;

  return {
    ...dalResult,
    enrollmentType: dalResult.enrollmentType as EnrollmentType,
    issuerType: dalResult.issuerType as IssuerType,
    externalConfigs: parsedExternalConfigs,
    defaults: parsedDefaults
  } as TCertificateProfile;
};

const requiresIssueCertForEnrollmentConfig = (data: {
  enrollmentType?: EnrollmentType;
  estConfig?: unknown;
  acmeConfig?: unknown;
  scepConfig?: unknown;
}): boolean =>
  data.enrollmentType === EnrollmentType.EST ||
  data.enrollmentType === EnrollmentType.ACME ||
  data.enrollmentType === EnrollmentType.SCEP ||
  data.estConfig !== undefined ||
  data.acmeConfig !== undefined ||
  data.scepConfig !== undefined;

export const certificateProfileServiceFactory = ({
  certificateProfileDAL,
  certificatePolicyDAL,
  certificatePolicyService,
  apiEnrollmentConfigDAL,
  estEnrollmentConfigDAL,
  acmeEnrollmentConfigDAL,
  scepEnrollmentConfigDAL,
  scepDynamicChallengeDAL,
  certificateBodyDAL,
  certificateSecretDAL,
  certificateAuthorityDAL,
  certificateAuthoritySecretDAL,
  certificateAuthorityCertDAL,
  caKeySourceService,
  externalCertificateAuthorityDAL,
  projectPermissionService,
  applicationPermissionService,
  pkiResourcePermissionService,
  pkiResourceAccessService,
  kmsDataKeyService,
  kmsKeyService,
  resourceMetadataDAL,
  pkiApplicationProfileDAL
}: TCertificateProfileServiceFactoryDep) => {
  const $assertProfileAccess = async ({
    actor,
    profile,
    action,
    legacyAction
  }: {
    actor: TActorContext;
    profile: { id: string; projectId: string; slug: string };
    action: PkiResourcePermissionActions;
    legacyAction: ProjectPermissionCertificateProfileActions;
  }) => {
    if (pkiResourcePermissionService) {
      const resourcePermission = await pkiResourcePermissionService.getResourcePermission(
        {
          actor,
          projectId: profile.projectId,
          resourceType: ResourceType.CertificateProfile,
          resourceId: profile.id
        },
        action === PkiResourcePermissionActions.Read ? undefined : { readFrom: ReadFrom.Primary }
      );
      resourcePermission.assert({
        action,
        subject: PkiResourcePermissionSub.CertificateProfile
      });
      return;
    }
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: profile.projectId,
      type: ProjectType.CertificateManager
    });
    permission.assert({
      action: legacyAction,
      subject: ProjectPermissionSub.CertificateProfiles,
      fields: { slug: profile.slug }
    });
  };

  const $assertCrossEntityEditAccess = async ({
    actor,
    projectId,
    caId,
    policy
  }: {
    actor: TActorContext;
    projectId: string;
    caId?: string | null;
    policy?: { id: string; name: string } | null;
  }) => {
    if (!pkiResourcePermissionService) return;
    if (caId) {
      const ca = await certificateAuthorityDAL.findById(caId);
      const caPerm = await pkiResourcePermissionService.getResourcePermission(
        {
          actor,
          projectId,
          resourceType: ResourceType.CertificateAuthority,
          resourceId: caId
        },
        { readFrom: ReadFrom.Primary }
      );
      if (
        !caPerm.can({
          action: PkiResourcePermissionActions.Edit,
          subject: PkiResourcePermissionSub.CertificateAuthority
        })
      ) {
        const caLabel = ca?.name ?? caId;
        throw new ForbiddenRequestError({
          message: `You need Admin or Operator access on certificate authority '${caLabel}' to use it in a certificate profile. Request access or add yourself through Manage Access on '${caLabel}'.`
        });
      }
    }
    if (policy) {
      const policyPerm = await pkiResourcePermissionService.getResourcePermission(
        {
          actor,
          projectId,
          resourceType: ResourceType.CertificatePolicy,
          resourceId: policy.id
        },
        { readFrom: ReadFrom.Primary }
      );
      if (
        !policyPerm.can({
          action: PkiResourcePermissionActions.Edit,
          subject: PkiResourcePermissionSub.CertificatePolicy
        })
      ) {
        throw new ForbiddenRequestError({
          message: `You need Admin or Operator access on certificate policy '${policy.name}' to use it in a certificate profile. Request access or add yourself through Manage Access on '${policy.name}'.`
        });
      }
    }
  };

  const validateProfileCustomExtensions = async ({
    certificatePolicyId,
    caId,
    defaults
  }: {
    certificatePolicyId?: string | null;
    caId?: string | null;
    defaults?: TCertificateProfileDefaults | null;
  }) => {
    const declarations = defaults?.customExtensions;
    if (!declarations?.length) return;

    if (declarations.length > MAX_CUSTOM_EXTENSIONS_PER_PROFILE) {
      throw new BadRequestError({
        message: `A profile cannot declare more than ${MAX_CUSTOM_EXTENSIONS_PER_PROFILE} custom extensions`
      });
    }

    const seenOids = new Set<string>();
    for (const declaration of declarations) {
      if (seenOids.has(declaration.oid)) {
        throw new BadRequestError({
          message: `Duplicate custom extension for OID '${declaration.oid}'. Each OID must appear only once.`
        });
      }
      seenOids.add(declaration.oid);

      if (isReservedExtensionOid(declaration.oid)) {
        throw new BadRequestError({ message: describeReservedExtensionOid(declaration.oid) });
      }
    }

    const policy = certificatePolicyId ? await certificatePolicyDAL.findById(certificatePolicyId) : null;
    const { errors } = resolveCustomExtensions({
      declarations,
      rules: policy?.customExtensions as TCustomExtensionRule[] | null | undefined,
      skipRequired: true
    });
    if (errors.length) {
      throw new BadRequestError({ message: errors.join(" ") });
    }

    if (caId) {
      const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
      const caType = (ca?.externalCa?.type ?? CaType.INTERNAL) as CaType;
      if (!caSupportsCapability(caType, CaCapability.CUSTOM_EXTENSIONS)) {
        throw new BadRequestError({
          message: `${CERTIFICATE_AUTHORITIES_TYPE_MAP[caType] ?? caType} certificate authorities cannot carry custom extensions, so this profile cannot declare any. Use an internal certificate authority, ${CERTIFICATE_AUTHORITIES_TYPE_MAP[CaType.ADCS]}, or ${CERTIFICATE_AUTHORITIES_TYPE_MAP[CaType.AWS_PCA]} instead.`
        });
      }

      if (caType === CaType.AWS_PCA && declarations.length > MAX_CUSTOM_EXTENSIONS_PER_AWS_PCA_PROFILE) {
        throw new BadRequestError({
          message: `AWS Private CA accepts at most ${MAX_CUSTOM_EXTENSIONS_PER_AWS_PCA_PROFILE} custom extensions on a certificate, so this profile cannot declare ${declarations.length}.`
        });
      }
    }
  };

  const validateProfileDefaultsAgainstPolicy = ({
    policy,
    defaults,
    hasCa
  }: {
    policy: TCertificatePolicy;
    defaults: TCertificateProfileDefaults;
    hasCa: boolean;
  }) => {
    // The profile's stored enrollment type is legacy; the enrollment method lives on the application.
    const defaultSans = applyCommonNameDefaultSan({
      defaults,
      enrollmentType: EnrollmentType.API,
      commonName: defaults.commonName,
      subjectAlternativeNames: getFixedDefaultSubjectAltNames(defaults),
      requestedSubjectAlternativeNames: []
    }).subjectAlternativeNames;
    const request: TCertificateRequest = {
      commonName: defaults.commonName,
      organization: defaults.organization,
      organizationalUnit: defaults.organizationalUnit,
      country: defaults.country,
      state: defaults.state,
      locality: defaults.locality,
      // Issuance converts these names to punycode before its policy check, so the defaults are checked in that form.
      domainComponents: defaults.domainComponents && toAsciiDomainComponents(defaults.domainComponents),
      keyUsages: defaults.keyUsages,
      extendedKeyUsages: defaults.extendedKeyUsages,
      signatureAlgorithm: defaults.signatureAlgorithm,
      keyAlgorithm: resolveIssuedKeyAlgorithm({
        keyAlgorithm: defaults.keyAlgorithm,
        signatureAlgorithm: defaults.signatureAlgorithm,
        isSelfSigned: !hasCa
      }),
      validity: defaults.ttlDays ? { ttl: `${defaults.ttlDays}d` } : undefined,
      basicConstraints: defaults.basicConstraints,
      subjectAlternativeNames: defaultSans && toAsciiSans(defaultSans)
    };
    const result = certificatePolicyService.validateRequestAgainstPolicy(policy, request, { skipRequired: true });
    if (!result.isValid) {
      throw profileDefaultsViolationError(result.errors, result.ttlExceedsMax);
    }
  };

  const validateProfileDefaultSanReferences = ({
    policy,
    defaults
  }: {
    policy?: TCertificatePolicy | null;
    defaults?: TCertificateProfileDefaults | null;
  }) => {
    if (!policy) return;

    const error = describeUnsupportedCommonNameDefaultSans(policy, defaults?.subjectAltNames ?? []);
    if (error) {
      throw new BadRequestError({ message: error });
    }
  };

  const createProfile = async ({
    actor,
    projectId,
    data
  }: {
    actor: TActorContext;
    projectId: string;
    data: Omit<TCertificateProfileCreateData, "projectId">;
  }): Promise<TCertificateProfile> => {
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });
    permission.assert({
      action: ProjectPermissionCertificateProfileActions.Create,
      subject: ProjectPermissionSub.CertificateProfiles,
      fields: {
        slug: data.slug
      }
    });

    if (requiresIssueCertForEnrollmentConfig(data)) {
      permission.assert({
        action: ProjectPermissionCertificateProfileActions.IssueCert,
        subject: ProjectPermissionSub.CertificateProfiles,
        fields: {
          slug: data.slug
        }
      });
    }

    const enrollmentType = data.enrollmentType ?? EnrollmentType.API;

    // Validate that certificate policy exists and belongs to the same project
    const policy = data.certificatePolicyId ? await certificatePolicyDAL.findById(data.certificatePolicyId) : undefined;
    if (data.certificatePolicyId && (!policy || policy.projectId !== projectId)) {
      throw certificatePolicyNotFoundError(data.certificatePolicyId);
    }

    await validateCaProjectMatch(data.caId, projectId, certificateAuthorityDAL);

    await $assertCrossEntityEditAccess({
      actor,
      projectId,
      caId: data.caId,
      policy: policy ? { id: policy.id, name: policy.name } : null
    });

    // Check for slug uniqueness within project
    const existingSlugProfile = await certificateProfileDAL.findBySlugAndProjectId(data.slug, projectId);
    if (existingSlugProfile) {
      throw new ConflictError({
        message: `A certificate profile named '${data.slug}' already exists. Choose a different name.`
      });
    }

    validateIssuerTypeConstraints(data.issuerType, enrollmentType, data.caId ?? null);

    await validateApiOnlyEnrollmentType(data.caId, enrollmentType, externalCertificateAuthorityDAL);

    validateProfileDefaultSanReferences({ policy, defaults: data.defaults });

    // Validate defaults against policy constraints
    if (data.defaults && data.certificatePolicyId) {
      if (policy) {
        validateProfileDefaultsAgainstPolicy({ policy, defaults: data.defaults, hasCa: Boolean(data.caId) });
      }
    }

    await validateProfileCustomExtensions({
      certificatePolicyId: data.certificatePolicyId,
      caId: data.caId,
      defaults: data.defaults
    });

    await validateDefaultsAgainstCa(
      {
        signatureAlgorithm: data.defaults?.signatureAlgorithm,
        keyAlgorithm: data.defaults?.keyAlgorithm,
        keyUsages: withPolicyRequiredKeyUsages(data.defaults?.keyUsages, policy),
        usesScep: enrollmentType === EnrollmentType.SCEP
      },
      data.caId,
      { certificateAuthorityDAL, certificateAuthorityCertDAL, kmsDataKeyService, kmsKeyService }
    );

    // Validate external configs
    await validateExternalConfigs(
      data.externalConfigs,
      data.caId ?? null,
      certificateAuthorityDAL,
      externalCertificateAuthorityDAL
    );

    if (enrollmentType === EnrollmentType.ACME && data.acmeConfig) {
      if (data.acmeConfig.skipEabBinding && data.acmeConfig.skipDnsOwnershipVerification) {
        throw new ForbiddenRequestError({
          message: "Cannot skip both External Account Binding (EAB) and DNS ownership verification at the same time."
        });
      }
    }

    // Perform crypto operations before the transaction to avoid holding DB connections
    let precomputedScepConfig:
      | {
          encryptedRaPrivateKey: Buffer;
          raCertificatePem: string;
          raCertExpiresAt: Date;
          hashedChallengePassword: string | null;
          challengeType: string;
          includeCaCertInResponse: boolean;
          allowCertBasedRenewal: boolean;
          dynamicChallengeExpiryMinutes: number | null;
          dynamicChallengeMaxPending: number | null;
          signRaWithCa: boolean;
        }
      | undefined;

    if (enrollmentType === EnrollmentType.SCEP && data.scepConfig) {
      if (data.scepConfig.challengeType === ScepChallengeType.MICROSOFT_INTUNE) {
        throw new BadRequestError({
          message:
            "Microsoft Intune SCEP validation must be configured through an application's enrollment method, not directly on a certificate profile."
        });
      }

      const { signRaWithCa } = await resolveScepRaSigning({
        caId: data.caId,
        requestedSignRaWithCa: data.scepConfig.signRaWithCa,
        certificateAuthorityDAL
      });

      const raCert = await generateAndEncryptScepRaCertificate({
        slug: data.slug,
        caId: data.caId,
        signRaWithCa,
        projectId,
        deps: {
          certificateAuthorityDAL,
          certificateAuthoritySecretDAL,
          certificateAuthorityCertDAL,
          kmsDataKeyService,
          kmsKeyService,
          caKeySourceService
        }
      });

      const challengeType = (data.scepConfig.challengeType as ScepChallengeType) || ScepChallengeType.STATIC;
      let hashedChallengePassword: string | null = null;

      if (challengeType === ScepChallengeType.STATIC && data.scepConfig.challengePassword) {
        const appCfg = getConfig();
        hashedChallengePassword = await crypto
          .hashing()
          .createHash(data.scepConfig.challengePassword, appCfg.SALT_ROUNDS);
      }

      precomputedScepConfig = {
        encryptedRaPrivateKey: raCert.encryptedPrivateKey,
        raCertificatePem: raCert.certificatePem,
        raCertExpiresAt: raCert.expiresAt,
        hashedChallengePassword,
        challengeType,
        includeCaCertInResponse: data.scepConfig.includeCaCertInResponse ?? true,
        allowCertBasedRenewal: data.scepConfig.allowCertBasedRenewal ?? true,
        signRaWithCa,
        dynamicChallengeExpiryMinutes:
          challengeType === ScepChallengeType.DYNAMIC ? (data.scepConfig.dynamicChallengeExpiryMinutes ?? 60) : null,
        dynamicChallengeMaxPending:
          challengeType === ScepChallengeType.DYNAMIC ? (data.scepConfig.dynamicChallengeMaxPending ?? 100) : null
      };
    }

    let precomputedEstConfig: { hashedPassphrase: string; encryptedCaChain: Buffer | null } | undefined;
    if (enrollmentType === EnrollmentType.EST && data.estConfig) {
      const hashedPassphrase = await crypto.hashing().createHash(data.estConfig.passphrase, getConfig().SALT_ROUNDS);
      let encryptedCaChain: Buffer | null = null;
      if (!data.estConfig.disableBootstrapCaValidation && data.estConfig.caChain) {
        ({ encryptedCaChain } = await validateAndEncryptPemCaChain(
          data.estConfig.caChain,
          projectId,
          kmsDataKeyService,
          kmsKeyService
        ));
      }
      precomputedEstConfig = { hashedPassphrase, encryptedCaChain };
    }

    const precomputedAcmeEabSecret =
      enrollmentType === EnrollmentType.ACME && data.acmeConfig
        ? (await generateAndEncryptAcmeEabSecret(projectId, kmsDataKeyService, kmsKeyService)).encryptedEabSecret
        : undefined;

    // Create enrollment configs and profile
    const profile = await certificateProfileDAL.transaction(async (tx) => {
      let estConfigId: string | null = null;
      let apiConfigId: string | null = null;
      let acmeConfigId: string | null = null;
      let scepConfigId: string | null = null;

      if (enrollmentType === EnrollmentType.EST && data.estConfig && precomputedEstConfig) {
        const estConfig = await estEnrollmentConfigDAL.create(
          {
            disableBootstrapCaValidation: data.estConfig.disableBootstrapCaValidation,
            hashedPassphrase: precomputedEstConfig.hashedPassphrase,
            encryptedCaChain: precomputedEstConfig.encryptedCaChain
          },
          tx
        );
        estConfigId = estConfig.id;
      } else if (enrollmentType === EnrollmentType.API && data.apiConfig) {
        const apiConfig = await apiEnrollmentConfigDAL.create(
          {
            autoRenew: data.apiConfig.autoRenew,
            renewBeforeDays: data.apiConfig.renewBeforeDays
          },
          tx
        );
        apiConfigId = apiConfig.id;
      } else if (enrollmentType === EnrollmentType.ACME && data.acmeConfig && precomputedAcmeEabSecret) {
        const acmeConfig = await acmeEnrollmentConfigDAL.create(
          {
            skipDnsOwnershipVerification: data.acmeConfig.skipDnsOwnershipVerification ?? false,
            skipEabBinding: data.acmeConfig.skipEabBinding ?? false,
            encryptedEabSecret: precomputedAcmeEabSecret
          },
          tx
        );
        acmeConfigId = acmeConfig.id;
      } else if (precomputedScepConfig) {
        const scepConfig = await scepEnrollmentConfigDAL.create(
          {
            encryptedRaPrivateKey: precomputedScepConfig.encryptedRaPrivateKey,
            raCertificate: precomputedScepConfig.raCertificatePem,
            raCertExpiresAt: precomputedScepConfig.raCertExpiresAt,
            hashedChallengePassword: precomputedScepConfig.hashedChallengePassword,
            challengeType: precomputedScepConfig.challengeType,
            includeCaCertInResponse: precomputedScepConfig.includeCaCertInResponse,
            allowCertBasedRenewal: precomputedScepConfig.allowCertBasedRenewal,
            signRaWithCa: precomputedScepConfig.signRaWithCa,
            dynamicChallengeExpiryMinutes: precomputedScepConfig.dynamicChallengeExpiryMinutes,
            dynamicChallengeMaxPending: precomputedScepConfig.dynamicChallengeMaxPending
          },
          tx
        );
        scepConfigId = scepConfig.id;
      }

      // Create the profile with the created config IDs
      const { estConfig, apiConfig, acmeConfig, scepConfig: profileScepConfig, ...profileData } = data;
      const profileResult = await certificateProfileDAL.create(
        {
          ...profileData,
          projectId,
          enrollmentType,
          estConfigId,
          apiConfigId,
          acmeConfigId,
          scepConfigId,
          externalConfigs: data.externalConfigs
        },
        tx
      );

      if (pkiResourceAccessService) {
        await pkiResourceAccessService.grantCreatorFullAccess(
          {
            orgId: actor.org.id,
            projectId,
            resourceType: ResourceType.CertificateProfile,
            resourceId: profileResult.id,
            actor
          },
          tx
        );
      }

      return profileResult;
    });

    return convertDalToService(profile);
  };

  const $assertMicrosoftAutoenrollmentStillWorks = async (
    {
      profileId,
      profileSlug,
      certificatePolicyId,
      caId,
      keyAlgorithm,
      signatureAlgorithm
    }: {
      profileId: string;
      profileSlug: string;
      certificatePolicyId: string;
      caId?: string | null;
      keyAlgorithm?: CertKeyAlgorithm;
      signatureAlgorithm?: CertSignatureAlgorithm;
    },
    tx?: Knex
  ) => {
    if (!pkiApplicationProfileDAL) return;
    const enabledInApplicationNames = (
      await pkiApplicationProfileDAL.findAllByProfileId(profileId, tx ?? pkiApplicationProfileDAL.primaryNode())
    )
      .filter((attachment) => attachment.microsoftAutoenrollmentConfigId)
      .map((attachment) => attachment.applicationName);
    if (!enabledInApplicationNames.length) return;
    await assertProfileCaSupportsMicrosoftAutoenrollment(
      { profileSlug, caId, keyAlgorithm, enabledInApplicationNames },
      certificateAuthorityDAL,
      tx
    );
    const policy = await certificatePolicyDAL.findById(certificatePolicyId, tx);
    const signingCa = await loadTemplateSigningCa(caId, { certificateAuthorityDAL, certificateAuthoritySecretDAL }, tx);
    const keyProblem =
      policy &&
      findTemplatePolicyProblem(
        { slug: profileSlug, defaults: { keyAlgorithm, signatureAlgorithm } },
        signingCa,
        (request) =>
          certificatePolicyService.validateRequestAgainstPolicy(policy, request, { skipRequired: true }).isValid
      );
    if (keyProblem) {
      throw new BadRequestError({
        message: `Microsoft Autoenrollment is on for profile '${profileSlug}' in ${describeApplicationList(enabledInApplicationNames)}. This change would stop it working: ${keyProblem} You can also turn Microsoft Autoenrollment off there first.`
      });
    }
  };

  const updateProfile = async ({
    actor,
    profileId,
    data
  }: {
    actor: TActorContext;
    profileId: string;
    data: TCertificateProfileUpdate;
  }): Promise<TCertificateProfile> => {
    const existingProfile = await certificateProfileDAL.findByIdWithOwnerOrgId(profileId);
    if (!existingProfile || existingProfile.ownerOrgId !== actor.org.id) {
      throw certificateProfileNotFoundError(profileId);
    }

    await $assertProfileAccess({
      actor,
      profile: existingProfile,
      action: PkiResourcePermissionActions.Edit,
      legacyAction: ProjectPermissionCertificateProfileActions.Edit
    });

    if (!pkiResourcePermissionService && requiresIssueCertForEnrollmentConfig(data)) {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: existingProfile.projectId,
        type: ProjectType.CertificateManager
      });
      permission.assert({
        action: ProjectPermissionCertificateProfileActions.IssueCert,
        subject: ProjectPermissionSub.CertificateProfiles,
        fields: {
          slug: existingProfile.slug
        }
      });
    }

    const finalCertificatePolicyId =
      data.certificatePolicyId !== undefined ? data.certificatePolicyId : existingProfile.certificatePolicyId;
    const finalCertificatePolicy = await certificatePolicyDAL.findById(finalCertificatePolicyId);
    if (
      data.certificatePolicyId &&
      (!finalCertificatePolicy || finalCertificatePolicy.projectId !== existingProfile.projectId)
    ) {
      throw certificatePolicyNotFoundError(data.certificatePolicyId);
    }

    if (data.slug && data.slug !== existingProfile.slug) {
      const conflictingProfile = await certificateProfileDAL.findBySlugAndProjectId(
        data.slug,
        existingProfile.projectId
      );
      if (conflictingProfile && conflictingProfile.id !== profileId) {
        throw new ConflictError({
          message: `A certificate profile named '${data.slug}' already exists. Choose a different name.`
        });
      }
    }

    const finalIssuerType = data.issuerType || existingProfile.issuerType;
    const finalEnrollmentType = data.enrollmentType || existingProfile.enrollmentType;
    const finalCaId = data.caId !== undefined ? data.caId : existingProfile.caId;

    if (data.caId !== undefined) {
      await validateCaProjectMatch(data.caId, existingProfile.projectId, certificateAuthorityDAL);
    }

    // Cross-entity rule: leaving CA and policy unchanged allows saving edits without access on them;
    // switching to a different CA or policy requires Edit or Full Access on the new one.
    const isCaChanged = data.caId !== undefined && data.caId !== existingProfile.caId;
    const isPolicyChanged =
      data.certificatePolicyId !== undefined && data.certificatePolicyId !== existingProfile.certificatePolicyId;
    if (isCaChanged || isPolicyChanged) {
      await $assertCrossEntityEditAccess({
        actor,
        projectId: existingProfile.projectId,
        caId: isCaChanged ? data.caId : undefined,
        policy:
          isPolicyChanged && finalCertificatePolicy
            ? { id: finalCertificatePolicy.id, name: finalCertificatePolicy.name }
            : undefined
      });
    }

    validateIssuerTypeConstraints(finalIssuerType, finalEnrollmentType, finalCaId ?? null, existingProfile.caId);

    await validateApiOnlyEnrollmentType(finalCaId, finalEnrollmentType, externalCertificateAuthorityDAL);

    const existingKeyAlgorithm = (existingProfile.defaults as TCertificateProfileDefaults | null)?.keyAlgorithm;
    const finalKeyAlgorithm = data.defaults !== undefined ? data.defaults?.keyAlgorithm : existingKeyAlgorithm;
    const isWindowsTemplateChange =
      Boolean(pkiApplicationProfileDAL) && (finalCaId !== existingProfile.caId || data.defaults !== undefined);
    const windowsTemplate = {
      profileId,
      profileSlug: data.slug ?? existingProfile.slug,
      certificatePolicyId: existingProfile.certificatePolicyId,
      caId: finalCaId,
      keyAlgorithm: finalKeyAlgorithm,
      signatureAlgorithm:
        data.defaults !== undefined
          ? data.defaults?.signatureAlgorithm
          : (existingProfile.defaults as TCertificateProfileDefaults | null)?.signatureAlgorithm
    };
    if (isWindowsTemplateChange) await $assertMicrosoftAutoenrollmentStillWorks(windowsTemplate);
    // Validate external configs only if they are provided in the update
    if (data.externalConfigs !== undefined) {
      await validateExternalConfigs(
        data.externalConfigs,
        finalCaId ?? null,
        certificateAuthorityDAL,
        externalCertificateAuthorityDAL,
        true
      );
    }

    if (finalEnrollmentType === EnrollmentType.ACME && data.acmeConfig && existingProfile.acmeConfigId) {
      const existingAcmeConfig = await acmeEnrollmentConfigDAL.findById(existingProfile.acmeConfigId);
      if (existingAcmeConfig) {
        const finalSkipEabBinding = data.acmeConfig.skipEabBinding ?? existingAcmeConfig.skipEabBinding;
        const finalSkipDnsOwnershipVerification =
          data.acmeConfig.skipDnsOwnershipVerification ?? existingAcmeConfig.skipDnsOwnershipVerification;

        if (finalSkipEabBinding && finalSkipDnsOwnershipVerification) {
          throw new ForbiddenRequestError({
            message: "Cannot skip both External Account Binding (EAB) and DNS ownership verification at the same time."
          });
        }
      }
    }
    const finalDefaults =
      data.defaults !== undefined ? data.defaults : (existingProfile.defaults as TCertificateProfileDefaults | null);

    validateProfileDefaultSanReferences({ policy: finalCertificatePolicy, defaults: finalDefaults });

    // Validate defaults against policy constraints if provided
    if (data.defaults) {
      const policy = finalCertificatePolicy;
      if (policy) {
        validateProfileDefaultsAgainstPolicy({ policy, defaults: data.defaults, hasCa: Boolean(finalCaId) });
      }
    }

    await validateProfileCustomExtensions({
      certificatePolicyId: finalCertificatePolicyId,
      caId: data.caId !== undefined ? data.caId : existingProfile.caId,
      defaults: finalDefaults
    });

    if (
      finalCaId !== existingProfile.caId ||
      finalCertificatePolicyId !== existingProfile.certificatePolicyId ||
      data.defaults !== undefined ||
      finalEnrollmentType !== existingProfile.enrollmentType
    ) {
      await validateDefaultsAgainstCa(
        {
          signatureAlgorithm: finalDefaults?.signatureAlgorithm,
          keyAlgorithm: finalDefaults?.keyAlgorithm,
          keyUsages: withPolicyRequiredKeyUsages(finalDefaults?.keyUsages, finalCertificatePolicy),
          usesScep: finalEnrollmentType === EnrollmentType.SCEP
        },
        finalCaId,
        { certificateAuthorityDAL, certificateAuthorityCertDAL, kmsDataKeyService, kmsKeyService }
      );
    }

    const updatedData =
      finalIssuerType === IssuerType.SELF_SIGNED && existingProfile.caId ? { ...data, caId: null } : data;

    const { estConfig, apiConfig, acmeConfig, scepConfig, ...profileUpdateData } = updatedData;

    let estUpdateData:
      | { disableBootstrapCaValidation: boolean; hashedPassphrase?: string; encryptedCaChain?: Buffer }
      | undefined;
    if (estConfig && existingProfile.estConfigId) {
      estUpdateData = { disableBootstrapCaValidation: estConfig.disableBootstrapCaValidation ?? false };
      if (estConfig.passphrase) {
        estUpdateData.hashedPassphrase = await crypto
          .hashing()
          .createHash(estConfig.passphrase, getConfig().SALT_ROUNDS);
      }
      if (estConfig.caChain) {
        const { encryptedCaChain } = await validateAndEncryptPemCaChain(
          estConfig.caChain,
          existingProfile.projectId,
          kmsDataKeyService,
          kmsKeyService
        );
        estUpdateData.encryptedCaChain = encryptedCaChain;
      }
    }

    const updatedProfile = await certificateProfileDAL.transaction(async (tx) => {
      if (estUpdateData && existingProfile.estConfigId) {
        await estEnrollmentConfigDAL.updateById(existingProfile.estConfigId, estUpdateData, tx);
      }

      if (apiConfig && existingProfile.apiConfigId) {
        await apiEnrollmentConfigDAL.updateById(
          existingProfile.apiConfigId,
          {
            autoRenew: apiConfig.autoRenew,
            renewBeforeDays: apiConfig.renewBeforeDays
          },
          tx
        );
      }

      if (acmeConfig && existingProfile.acmeConfigId) {
        const acmeUpdateData: { skipDnsOwnershipVerification?: boolean; skipEabBinding?: boolean } = {};
        if (acmeConfig.skipDnsOwnershipVerification !== undefined) {
          acmeUpdateData.skipDnsOwnershipVerification = acmeConfig.skipDnsOwnershipVerification;
        }
        if (acmeConfig.skipEabBinding !== undefined) {
          acmeUpdateData.skipEabBinding = acmeConfig.skipEabBinding;
        }
        if (Object.keys(acmeUpdateData).length > 0) {
          await acmeEnrollmentConfigDAL.updateById(existingProfile.acmeConfigId, acmeUpdateData, tx);
        }
      }

      if (scepConfig && existingProfile.scepConfigId) {
        const existingScepConfig = await scepEnrollmentConfigDAL.findById(existingProfile.scepConfigId, tx);

        const scepUpdateData: {
          hashedChallengePassword?: string | null;
          challengeType?: string;
          includeCaCertInResponse?: boolean;
          allowCertBasedRenewal?: boolean;
          dynamicChallengeExpiryMinutes?: number | null;
          dynamicChallengeMaxPending?: number | null;
        } = {};

        if (scepConfig.challengeType !== undefined) {
          scepUpdateData.challengeType = scepConfig.challengeType;
          if (scepConfig.challengeType === ScepChallengeType.DYNAMIC) {
            scepUpdateData.hashedChallengePassword = null;
            scepUpdateData.dynamicChallengeExpiryMinutes = scepConfig.dynamicChallengeExpiryMinutes ?? 60;
            scepUpdateData.dynamicChallengeMaxPending = scepConfig.dynamicChallengeMaxPending ?? 100;
          }
          if (scepConfig.challengeType === ScepChallengeType.STATIC) {
            // Require password when switching from dynamic to static
            const isSwitchingFromDynamic = existingScepConfig?.challengeType === ScepChallengeType.DYNAMIC;
            if (isSwitchingFromDynamic && !scepConfig.challengePassword) {
              throw new BadRequestError({
                message: "Switching to static challenge type requires providing a challenge password"
              });
            }
            await scepDynamicChallengeDAL.deleteByConfigId(existingProfile.scepConfigId, tx);
            scepUpdateData.dynamicChallengeExpiryMinutes = null;
            scepUpdateData.dynamicChallengeMaxPending = null;
          }
        }
        if (scepConfig.challengePassword && scepUpdateData.challengeType !== ScepChallengeType.DYNAMIC) {
          scepUpdateData.hashedChallengePassword = await crypto
            .hashing()
            .createHash(scepConfig.challengePassword, getConfig().SALT_ROUNDS);
        }
        if (scepConfig.includeCaCertInResponse !== undefined) {
          scepUpdateData.includeCaCertInResponse = scepConfig.includeCaCertInResponse;
        }
        if (scepConfig.allowCertBasedRenewal !== undefined) {
          scepUpdateData.allowCertBasedRenewal = scepConfig.allowCertBasedRenewal;
        }
        if (scepUpdateData.challengeType === undefined && scepConfig.dynamicChallengeExpiryMinutes !== undefined) {
          scepUpdateData.dynamicChallengeExpiryMinutes = scepConfig.dynamicChallengeExpiryMinutes;
        }
        if (scepUpdateData.challengeType === undefined && scepConfig.dynamicChallengeMaxPending !== undefined) {
          scepUpdateData.dynamicChallengeMaxPending = scepConfig.dynamicChallengeMaxPending;
        }
        if (Object.keys(scepUpdateData).length > 0) {
          await scepEnrollmentConfigDAL.updateById(existingProfile.scepConfigId, scepUpdateData, tx);
        }
      }

      if (isWindowsTemplateChange) {
        await certificatePolicyDAL.lockById(existingProfile.certificatePolicyId, tx);
        await $assertMicrosoftAutoenrollmentStillWorks(windowsTemplate, tx);
      }
      const profileResult = await certificateProfileDAL.updateById(profileId, profileUpdateData, tx);
      return profileResult;
    });

    return convertDalToService(updatedProfile);
  };

  const $isMemberOfAnyAttachedApplication = async (
    profileId: string,
    projectId: string,
    actor: TActorContext
  ): Promise<boolean> => {
    if (!pkiApplicationProfileDAL) return false;
    const attachments = await pkiApplicationProfileDAL.findAllByProfileId(profileId);
    const reads = await Promise.all(
      attachments.map(async (attachment) => {
        const resourcePermission = await applicationPermissionService.getApplicationPermission({
          actor,
          projectId,
          applicationId: attachment.applicationId
        });
        return resourcePermission.can({
          action: ApplicationPermissionActions.Read,
          subject: ApplicationPermissionSub.Application
        });
      })
    );
    return reads.some(Boolean);
  };

  const getProfileById = async ({
    actor,
    profileId
  }: {
    actor: TActorContext;
    profileId: string;
  }): Promise<TCertificateProfile> => {
    const profile = await certificateProfileDAL.findByIdWithOwnerOrgId(profileId);
    // A profile in another organization answers like a missing one, so the ID's existence is not confirmed.
    if (!profile || profile.ownerOrgId !== actor.org.id) {
      throw certificateProfileNotFoundError(profileId);
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: profile.projectId,
      type: ProjectType.CertificateManager
    });

    const profileSubject = { slug: profile.slug };
    if (
      !permission.can({
        action: ProjectPermissionCertificateProfileActions.Read,
        subject: ProjectPermissionSub.CertificateProfiles,
        fields: profileSubject
      })
    ) {
      const allowedByApplication = await $isMemberOfAnyAttachedApplication(profileId, profile.projectId, actor);
      if (!allowedByApplication) {
        permission.assert({
          action: ProjectPermissionCertificateProfileActions.Read,
          subject: ProjectPermissionSub.CertificateProfiles,
          fields: profileSubject
        });
      }
    }

    const converted = convertDalToService(profile);

    return converted;
  };

  const getProfileByIdWithConfigs = async ({
    actor,
    profileId
  }: {
    actor: TActorContext;
    profileId: string;
  }): Promise<TCertificateProfileWithConfigs> => {
    const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
    // A profile in another organization answers like a missing one, so the ID's existence is not confirmed.
    if (!profile || profile.project?.orgId !== actor.org.id) {
      throw certificateProfileNotFoundError(profileId);
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: profile.projectId,
      type: ProjectType.CertificateManager
    });

    const profileWithConfigsSubject = {
      slug: profile.slug
    };
    if (
      !permission.can({
        action: ProjectPermissionCertificateProfileActions.Read,
        subject: ProjectPermissionSub.CertificateProfiles,
        fields: profileWithConfigsSubject
      })
    ) {
      const allowedByApplication = await $isMemberOfAnyAttachedApplication(profileId, profile.projectId, actor);
      if (!allowedByApplication) {
        permission.assert({
          action: ProjectPermissionCertificateProfileActions.Read,
          subject: ProjectPermissionSub.CertificateProfiles,
          fields: profileWithConfigsSubject
        });
      }
    }

    if (profile.estConfig && profile.estConfig.caChain) {
      try {
        const estConfig = await estEnrollmentConfigDAL.findById(profile.estConfigId!);
        if (estConfig && estConfig.encryptedCaChain) {
          const decryptedCaChain = await decryptCaChain(
            estConfig.encryptedCaChain,
            profile.projectId,
            kmsDataKeyService,
            kmsKeyService
          );
          profile.estConfig.caChain = decryptedCaChain;
        } else {
          profile.estConfig.caChain = "";
        }
      } catch (error) {
        profile.estConfig.caChain = "";
      }
    }

    if (profile.enrollmentType === EnrollmentType.ACME && profile.acmeConfig) {
      profile.acmeConfig.directoryUrl = buildUrl(profile.id, "/directory");
      if (profile.acmeConfig.encryptedEabSecret) {
        profile.acmeConfig.encryptedEabSecret = undefined;
      }
    }

    if (profile.enrollmentType === EnrollmentType.SCEP && profile.scepConfig) {
      const appCfg = getConfig();
      const siteUrl = appCfg.SITE_URL ?? "";
      profile.scepConfig.scepEndpointUrl = `${siteUrl}/scep/${profile.id}/pkiclient.exe`;
      if (profile.scepConfig.challengeType === ScepChallengeType.DYNAMIC) {
        profile.scepConfig.challengeEndpointUrl = `${siteUrl}/scep/${profile.id}/challenge`;
      } else {
        delete profile.scepConfig.dynamicChallengeExpiryMinutes;
        delete profile.scepConfig.dynamicChallengeMaxPending;
      }
    }

    // Parse externalConfigs from JSON string to object if it exists
    let parsedExternalConfigs: Record<string, unknown> | null = null;
    if (profile.externalConfigs && typeof profile.externalConfigs === "string") {
      try {
        parsedExternalConfigs = JSON.parse(profile.externalConfigs) as Record<string, unknown>;
      } catch {
        // If parsing fails, leave as null
        parsedExternalConfigs = null;
      }
    } else if (profile.externalConfigs && typeof profile.externalConfigs === "object") {
      // Already an object, use as-is
      parsedExternalConfigs = profile.externalConfigs;
    }

    return {
      ...profile,
      enrollmentType: profile.enrollmentType as EnrollmentType,
      externalConfigs: parsedExternalConfigs
    };
  };

  const getProfileBySlug = async ({
    actor,
    projectId,
    slug
  }: {
    actor: TActorContext;
    projectId: string;
    slug: string;
  }): Promise<TCertificateProfile> => {
    const profile = await certificateProfileDAL.findBySlugAndProjectId(slug, projectId);
    if (!profile) {
      throw new NotFoundError({
        message: `Certificate profile named '${slug}' not found in this organization. List your organization's certificate profiles with GET /api/v1/cert-manager/certificate-profiles to find the right name.`
      });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    const profileSlugSubject = { slug };
    if (
      !permission.can({
        action: ProjectPermissionCertificateProfileActions.Read,
        subject: ProjectPermissionSub.CertificateProfiles,
        fields: profileSlugSubject
      })
    ) {
      const allowedByApplication = await $isMemberOfAnyAttachedApplication(profile.id, projectId, actor);
      if (!allowedByApplication) {
        permission.assert({
          action: ProjectPermissionCertificateProfileActions.Read,
          subject: ProjectPermissionSub.CertificateProfiles,
          fields: profileSlugSubject
        });
      }
    }

    return convertDalToService(profile);
  };

  const listProfiles = async ({
    actor,
    projectId,
    offset = 0,
    limit = 20,
    search,
    enrollmentType,
    issuerType,
    caId,
    applicationId
  }: {
    actor: TActorContext;
    projectId: string;
    offset?: number;
    limit?: number;
    search?: string;
    enrollmentType?: EnrollmentType;
    issuerType?: IssuerType;
    caId?: string;
    applicationId?: string;
  }): Promise<{
    profiles: TCertificateProfileWithConfigs[];
    totalCount: number;
  }> => {
    let processedRules: ReturnType<typeof getProcessedPermissionRules> | undefined;
    let attachedProfileIds: string[] | undefined;
    if (
      applicationId &&
      pkiApplicationProfileDAL &&
      (actor.principal.type === ActorType.USER || actor.principal.type === ActorType.IDENTITY)
    ) {
      const permission = await applicationPermissionService.getApplicationPermission({
        actor,
        projectId,
        applicationId
      });
      permission.assert({
        action: ApplicationPermissionActions.Read,
        subject: ApplicationPermissionSub.Application
      });
      const attached = await pkiApplicationProfileDAL.findByApplicationId(applicationId);
      attachedProfileIds = attached.map((p) => p.profileId);
    } else {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId,
        type: ProjectType.CertificateManager
      });
      permission.assert({
        action: ProjectPermissionCertificateProfileActions.Read,
        subject: ProjectPermissionSub.CertificateProfiles
      });

      processedRules = getProcessedPermissionRules(
        permission.toAbility(),
        ProjectPermissionCertificateProfileActions.Read,
        ProjectPermissionSub.CertificateProfiles
      );
    }

    if (attachedProfileIds && attachedProfileIds.length === 0) {
      return { profiles: [], totalCount: 0 };
    }

    const profiles = await certificateProfileDAL.findByProjectId(
      projectId,
      {
        offset,
        limit,
        search,
        enrollmentType,
        issuerType,
        caId,
        profileIds: attachedProfileIds
      },
      processedRules
    );

    const totalCount = await certificateProfileDAL.countByProjectId(
      projectId,
      {
        search,
        enrollmentType,
        issuerType,
        caId,
        profileIds: attachedProfileIds
      },
      processedRules
    );

    const convertedProfiles = await Promise.all(
      profiles.map(async (profile) => {
        const profileWithConfigs = profile as TCertificateProfileWithConfigs;

        let decryptedEstConfig = profileWithConfigs.estConfig;
        if (decryptedEstConfig && profileWithConfigs.estConfigId) {
          try {
            const estConfig = await estEnrollmentConfigDAL.findById(profileWithConfigs.estConfigId);
            if (estConfig && estConfig.encryptedCaChain) {
              const decryptedCaChain = await decryptCaChain(
                estConfig.encryptedCaChain,
                projectId,
                kmsDataKeyService,
                kmsKeyService
              );
              decryptedEstConfig = {
                ...decryptedEstConfig,
                caChain: decryptedCaChain
              };
            } else if (decryptedEstConfig) {
              decryptedEstConfig = {
                ...decryptedEstConfig,
                caChain: ""
              };
            }
          } catch (error) {
            if (decryptedEstConfig) {
              decryptedEstConfig = {
                ...decryptedEstConfig,
                caChain: ""
              };
            }
          }
        }

        const converted = convertDalToService(profileWithConfigs);
        const appCfg = getConfig();
        const siteUrl = appCfg.SITE_URL ?? "";
        const result: TCertificateProfileWithConfigs = {
          ...converted,
          estConfig: decryptedEstConfig,
          apiConfig: profileWithConfigs.apiConfig,
          acmeConfig: profileWithConfigs.acmeConfig
            ? { ...profileWithConfigs.acmeConfig, directoryUrl: buildUrl(profile.id, "/directory") }
            : undefined,
          scepConfig: profileWithConfigs.scepConfig
            ? {
                ...profileWithConfigs.scepConfig,
                scepEndpointUrl: `${siteUrl}/scep/${profile.id}/pkiclient.exe`,
                ...(profileWithConfigs.scepConfig.challengeType === ScepChallengeType.DYNAMIC
                  ? { challengeEndpointUrl: `${siteUrl}/scep/${profile.id}/challenge` }
                  : {
                      dynamicChallengeExpiryMinutes: undefined,
                      dynamicChallengeMaxPending: undefined
                    })
              }
            : undefined
        };

        return result;
      })
    );

    return {
      profiles: convertedProfiles,
      totalCount
    };
  };

  const deleteProfile = async ({
    actor,
    profileId
  }: {
    actor: TActorContext;
    profileId: string;
  }): Promise<TCertificateProfile> => {
    const profile = await certificateProfileDAL.findByIdWithOwnerOrgId(profileId);
    if (!profile || profile.ownerOrgId !== actor.org.id) {
      throw certificateProfileNotFoundError(profileId);
    }

    await $assertProfileAccess({
      actor,
      profile,
      action: PkiResourcePermissionActions.Delete,
      legacyAction: ProjectPermissionCertificateProfileActions.Delete
    });

    if (pkiApplicationProfileDAL) {
      const attachments = await pkiApplicationProfileDAL.findAllByProfileId(profileId);
      if (attachments.length > 0) {
        const uniqueNames = Array.from(new Set(attachments.map((a) => a.applicationName))).sort();
        const preview = uniqueNames.slice(0, 5).join(", ");
        const remaining = uniqueNames.length - 5;
        const list = remaining > 0 ? `${preview}, and ${remaining} more` : preview;
        throw new BadRequestError({
          message: `Cannot delete this certificate profile while it is attached to ${uniqueNames.length} application${
            uniqueNames.length === 1 ? "" : "s"
          } (${list}). Detach the profile from those applications first.`
        });
      }
    }

    const deletedProfile = await certificateProfileDAL.transaction(async (tx) => {
      if (pkiResourceAccessService) {
        await pkiResourceAccessService.deleteAllResourceGrants(
          {
            orgId: actor.org.id,
            projectId: profile.projectId,
            resourceType: ResourceType.CertificateProfile,
            resourceId: profileId
          },
          tx
        );
      }
      return certificateProfileDAL.deleteById(profileId, tx);
    });
    if (!deletedProfile) {
      throw new NotFoundError({ message: "Failed to delete certificate profile" });
    }
    return convertDalToService(deletedProfile);
  };

  const getProfileCertificates = async ({
    actor,
    profileId,
    offset = 0,
    limit = 20,
    status,
    search
  }: {
    actor: TActorContext;
    profileId: string;
    offset?: number;
    limit?: number;
    status?: CertStatus;
    search?: string;
  }): Promise<TCertificateProfileCertificate[]> => {
    const profile = await certificateProfileDAL.findByIdWithOwnerOrgId(profileId);
    if (!profile || profile.ownerOrgId !== actor.org.id) {
      throw certificateProfileNotFoundError(profileId);
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: profile.projectId,
      type: ProjectType.CertificateManager
    });
    permission.assert({
      action: ProjectPermissionCertificateProfileActions.Read,
      subject: ProjectPermissionSub.CertificateProfiles,
      fields: {
        slug: profile.slug
      }
    });
    // Profile read alone doesn't cover the certificates: list only those the inventory would show this actor.
    permission.assert({
      action: ProjectPermissionCertificateActions.Read,
      subject: ProjectPermissionSub.Certificates
    });

    const certificates = await certificateProfileDAL.getCertificatesByProfile(
      profileId,
      {
        offset,
        limit,
        status,
        search
      },
      getProcessedPermissionRules(
        permission.toAbility(),
        ProjectPermissionCertificateActions.Read,
        ProjectPermissionSub.Certificates
      )
    );

    return certificates;
  };

  const getLatestActiveCertificateBundle = async ({
    actor,
    profileId
  }: {
    actor: TActorContext;
    profileId: string;
  }) => {
    const profile = await certificateProfileDAL.findByIdWithOwnerOrgId(profileId);
    if (!profile || profile.ownerOrgId !== actor.org.id) {
      throw certificateProfileNotFoundError(profileId);
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: profile.projectId,
      type: ProjectType.CertificateManager
    });
    permission.assert({
      action: ProjectPermissionCertificateProfileActions.Read,
      subject: ProjectPermissionSub.CertificateProfiles,
      fields: {
        slug: profile.slug
      }
    });

    const cert = await certificateProfileDAL.getLatestActiveCertificateForProfile(profileId);

    if (!cert) {
      return null;
    }

    const metadataRows = await resourceMetadataDAL.find({ certificateId: cert.id });
    const certMetadata = metadataRows.map(({ key, value }) => ({ key, value: value || "" }));

    const certSubject = {
      commonName: cert.commonName,
      altNames: cert.altNames?.split(",").map((s) => s.trim()),
      serialNumber: cert.serialNumber,
      metadata: certMetadata
    };
    permission.assert({
      action: ProjectPermissionCertificateActions.Read,
      subject: ProjectPermissionSub.Certificates,
      fields: certSubject
    });

    if (cert.applicationId) {
      const resourcePermission = await applicationPermissionService.getApplicationPermission({
        actor,
        projectId: cert.projectId,
        applicationId: cert.applicationId
      });
      const allowedByApplication = resourcePermission.can({
        action: ApplicationCertificatePermissionActions.ReadPrivateKey,
        subject: ApplicationPermissionSub.Certificates
      });
      if (!allowedByApplication) {
        throw new ForbiddenRequestError({
          message: "You don't have permission to read this certificate's private key"
        });
      }
    } else {
      permission.assert({
        action: ProjectPermissionCertificateActions.ReadPrivateKey,
        subject: ProjectPermissionSub.Certificates,
        fields: certSubject
      });
    }

    const certBody = await certificateBodyDAL.findOne({ certId: cert.id });

    const certificateManagerKeyId = await kmsDataKeyService.getProjectCertificateKmsKeyId(cert.projectId);

    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({
      kmsId: certificateManagerKeyId
    });
    const decryptedCert = await kmsDecryptor({
      cipherTextBlob: certBody.encryptedCertificate
    });

    const certObj = new x509.X509Certificate(decryptedCert);
    const certificate = certObj.toString("pem");

    const certificateChain = certBody.encryptedCertificateChain
      ? (await kmsDecryptor({ cipherTextBlob: certBody.encryptedCertificateChain })).toString()
      : "";

    let privateKey = null;
    try {
      const { certPrivateKey } = await getCertificateCredentials({
        certId: cert.id,
        projectId: cert.projectId,
        certificateSecretDAL,
        kmsDataKeyService,
        kmsKeyService
      });
      privateKey = certPrivateKey;
    } catch (error) {
      // Private key might not exist for ACME certificates or other external workflows
      // where the key is generated client-side
      if (error instanceof NotFoundError) {
        privateKey = null;
      } else {
        throw error;
      }
    }

    return {
      certificate,
      certificateChain,
      privateKey,
      profile,
      certObj: cert
    };
  };

  const getEstConfigurationByProfile = async (
    params:
      | {
          profileId: string;
          applicationId?: string;
          isInternal: true;
        }
      | {
          actor: TActorContext;
          profileId: string;
          applicationId?: string;
          isInternal?: false;
        }
  ) => {
    const { profileId, applicationId, isInternal = false } = params;
    const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
    if (!profile) {
      throw certificateProfileNotFoundError(profileId);
    }

    if (!isInternal) {
      const { actor } = params as {
        actor: TActorContext;
      };
      if (profile.project?.orgId !== actor.org.id) {
        throw certificateProfileNotFoundError(profileId);
      }

      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: profile.projectId,
        type: ProjectType.CertificateManager
      });

      permission.assert({
        action: ProjectPermissionCertificateProfileActions.Read,
        subject: ProjectPermissionSub.CertificateProfiles,
        fields: {
          slug: profile.slug
        }
      });
    }

    if (!applicationId && profile.enrollmentType !== EnrollmentType.EST) {
      throw enrollmentTypeMismatchError(profile.enrollmentType, EnrollmentType.EST);
    }

    if (applicationId && pkiApplicationProfileDAL) {
      const junction = await pkiApplicationProfileDAL.findOneByApplicationAndProfile(applicationId, profileId);
      if (!junction) {
        throw new NotFoundError({
          message: `Profile '${profileId}' is not attached to application '${applicationId}'.`
        });
      }
      if (!junction.estConfigId) {
        throw new NotFoundError({
          message: "EST configuration not found for this Application/Profile pair."
        });
      }
      const estConfig = await estEnrollmentConfigDAL.findById(junction.estConfigId);
      if (!estConfig) {
        throw new NotFoundError({ message: "EST configuration not found." });
      }
      return {
        orgId: profile.projectId,
        isEnabled: true,
        caChain: estConfig.encryptedCaChain ?? null,
        disableBootstrapCertValidation: estConfig.disableBootstrapCaValidation ?? false,
        hashedPassphrase: estConfig.hashedPassphrase
      };
    }

    if (!profile.estConfig) {
      throw new NotFoundError({ message: "EST configuration not found for this profile" });
    }

    return {
      orgId: profile.projectId,
      isEnabled: true,
      caChain: profile.estConfig.caChain,
      disableBootstrapCertValidation: profile.estConfig.disableBootstrapCaValidation,
      hashedPassphrase: profile.estConfig.passphrase
    };
  };

  const revealAcmeEabSecret = async ({ actor, profileId }: { actor: TActorContext; profileId: string }) => {
    const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
    if (!profile || profile.project?.orgId !== actor.org.id) {
      throw certificateProfileNotFoundError(profileId);
    }

    await $assertProfileAccess({
      actor,
      profile,
      action: PkiResourcePermissionActions.Edit,
      legacyAction: ProjectPermissionCertificateProfileActions.RevealAcmeEabSecret
    });

    if (profile.enrollmentType !== EnrollmentType.ACME) {
      throw enrollmentTypeMismatchError(profile.enrollmentType, EnrollmentType.ACME);
    }
    if (!profile.acmeConfig) {
      throw new NotFoundError({ message: "ACME configuration not found for this profile" });
    }

    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(profile.projectId);

    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({
      kmsId: certificateManagerKmsId
    });
    const eabSecret = await kmsDecryptor({ cipherTextBlob: profile.acmeConfig.encryptedEabSecret! });
    return { eabKid: profile.id, eabSecret: eabSecret.toString("base64url") };
  };

  return {
    createProfile,
    updateProfile,
    getProfileById,
    getProfileByIdWithConfigs,
    getProfileBySlug,
    listProfiles,
    deleteProfile,
    getProfileCertificates,
    getLatestActiveCertificateBundle,
    getEstConfigurationByProfile,
    revealAcmeEabSecret
  };
};
