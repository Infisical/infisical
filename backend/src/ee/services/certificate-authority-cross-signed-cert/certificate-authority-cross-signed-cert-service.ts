import * as x509 from "@peculiar/x509";

import { TCertificateAuthorityCrossSignedCerts, ProjectType, ResourceType } from "@app/db/schemas";
import {
  PkiResourcePermissionActions,
  PkiResourcePermissionSub,
  TPkiResourcePermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionCertificateAuthorityActions,
  ProjectPermissionSub,
  ProjectPermission,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TCertificateAuthorityCertDALFactory } from "@app/services/certificate-authority/certificate-authority-cert-dal";
import { TCertificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import { CaStatus } from "@app/services/certificate-authority/certificate-authority-enums";
import { caNotFoundError } from "@app/services/certificate-authority/certificate-authority-errors";
import {
  expandInternalCa,
  getCaCertChain,
  getPublicKeyFingerprint
} from "@app/services/certificate-authority/certificate-authority-fns";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { TCertificateAuthorityCrossSignedCertDALFactory } from "./certificate-authority-cross-signed-cert-dal";
import { validateCrossSignedCertificate } from "./certificate-authority-cross-signed-cert-fns";
import {
  TDeleteCaCrossSignedCertDTO,
  TGetCaCrossSignedCertDTO,
  TImportCaCrossSignedCertDTO
} from "./certificate-authority-cross-signed-cert-types";

type TCertificateAuthorityCrossSignedCertServiceFactoryDep = {
  certificateAuthorityDAL: Pick<
    TCertificateAuthorityDALFactory,
    "findByIdWithAssociatedCa" | "findById" | "findMaxSubCaDepth"
  >;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "findById">;
  certificateAuthorityCrossSignedCertDAL: Pick<
    TCertificateAuthorityCrossSignedCertDALFactory,
    "findOne" | "findByCaIdForUpdate" | "upsert" | "delete" | "transaction"
  >;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  projectPermissionService: TProjectPermissionService;
  pkiResourcePermissionService?: TPkiResourcePermissionService;
  licenseService: TLicenseService;
};

export type TCertificateAuthorityCrossSignedCertServiceFactory = ReturnType<
  typeof certificateAuthorityCrossSignedCertServiceFactory
>;

export const certificateAuthorityCrossSignedCertServiceFactory = ({
  certificateAuthorityDAL,
  certificateAuthorityCertDAL,
  certificateAuthorityCrossSignedCertDAL,
  projectDAL,
  kmsDataKeyService,
  kmsKeyService,
  projectPermissionService,
  pkiResourcePermissionService,
  licenseService
}: TCertificateAuthorityCrossSignedCertServiceFactoryDep) => {
  const $toCrossSignedCertMetadata = (crossSignedCert: TCertificateAuthorityCrossSignedCerts) => ({
    caId: crossSignedCert.caId,
    issuer: crossSignedCert.issuer,
    serialNumber: crossSignedCert.serialNumber,
    notBefore: crossSignedCert.notBefore,
    notAfter: crossSignedCert.notAfter
  });

  const $decryptCaCrossSignedCert = async (
    projectId: string,
    crossSignedCert: TCertificateAuthorityCrossSignedCerts
  ) => {
    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(projectId);
    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({
      kmsId: certificateManagerKmsId
    });

    const decryptedCertificate = await kmsDecryptor({ cipherTextBlob: crossSignedCert.encryptedCertificate });
    const decryptedCertificateChain = await kmsDecryptor({ cipherTextBlob: crossSignedCert.encryptedCertificateChain });

    return {
      ...$toCrossSignedCertMetadata(crossSignedCert),
      certificate: new x509.X509Certificate(decryptedCertificate).toString("pem"),
      certificateChain: decryptedCertificateChain.toString("utf-8")
    };
  };

  const $getInternalCaInActorOrg = async (caId: string, actorOrgId: string) => {
    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    const project = ca.internalCa?.id ? await projectDAL.findById(ca.projectId) : undefined;
    if (!ca.internalCa?.id || project?.orgId !== actorOrgId) {
      throw caNotFoundError(caId);
    }
    return { ...ca, internalCa: ca.internalCa };
  };

  const $assertCanManageCrossSignedCert = (permission: ProjectPermission, caName: string) => {
    const caSubject = { name: caName };
    permission.assert({
      action: ProjectPermissionCertificateAuthorityActions.IssueCACertificate,
      subject: ProjectPermissionSub.CertificateAuthorities,
      fields: caSubject
    });
    permission.assert({
      action: ProjectPermissionCertificateAuthorityActions.Edit,
      subject: ProjectPermissionSub.CertificateAuthorities,
      fields: caSubject
    });
  };

  const importCaCrossSignedCert = async ({
    caId,
    certificate,
    certificateChain,
    actor
  }: TImportCaCrossSignedCertDTO) => {
    const ca = await $getInternalCaInActorOrg(caId, actor.org.id);

    if (pkiResourcePermissionService) {
      const resourcePermission = await pkiResourcePermissionService.getResourcePermission(
        {
          actor,
          projectId: ca.projectId,
          resourceType: ResourceType.CertificateAuthority,
          resourceId: ca.id
        },
        { readFrom: ReadFrom.Primary }
      );
      resourcePermission.assert({
        action: PkiResourcePermissionActions.Edit,
        subject: PkiResourcePermissionSub.CertificateAuthority
      });
    } else {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: ca.projectId,
        type: ProjectType.CertificateManager
      });

      $assertCanManageCrossSignedCert(permission, ca.name);
    }

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.PkiCrossSignedCa)) {
      throw new BadRequestError({
        message:
          "Failed to import a cross-signed certificate due to plan restriction. Upgrade plan to use cross-signed CA certificates."
      });
    }

    if (ca.status !== CaStatus.ACTIVE || !ca.internalCa.activeCaCertId) {
      throw new BadRequestError({
        message: `CA '${ca.name}' is not active. Install its certificate and enable it before importing a cross-signed certificate.`
      });
    }

    const { caCert, caCertChain } = await getCaCertChain({
      caCertId: ca.internalCa.activeCaCertId,
      certificateAuthorityDAL,
      certificateAuthorityCertDAL,
      kmsDataKeyService,
      kmsKeyService
    });

    const subCaDepth = await certificateAuthorityDAL.findMaxSubCaDepth(ca.id);

    const { crossSignedCertObj, crossSignedCertChainPem, maxPathLength } = await validateCrossSignedCertificate({
      caCertificate: caCert,
      caCertificateChain: caCertChain,
      subCaDepth,
      certificate,
      certificateChain
    });

    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(ca.projectId);
    const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({
      kmsId: certificateManagerKmsId
    });

    const { cipherTextBlob: encryptedCertificate } = await kmsEncryptor({
      plainText: Buffer.from(new Uint8Array(crossSignedCertObj.rawData))
    });
    const { cipherTextBlob: encryptedCertificateChain } = await kmsEncryptor({
      plainText: Buffer.from(crossSignedCertChainPem)
    });

    const { replacedCrossSignedCert, crossSignedCert } = await certificateAuthorityCrossSignedCertDAL.transaction(
      async (tx) => {
        const existingCrossSignedCert = await certificateAuthorityCrossSignedCertDAL.findByCaIdForUpdate(ca.id, tx);

        if (maxPathLength !== null && (await certificateAuthorityDAL.findMaxSubCaDepth(ca.id, tx)) > maxPathLength) {
          throw new BadRequestError({
            message:
              "This certificate allows fewer CA levels below it than the CAs under this CA need. Have the old CA keep the path length from the CSR."
          });
        }

        const [upsertedCrossSignedCert] = await certificateAuthorityCrossSignedCertDAL.upsert(
          [
            {
              caId: ca.id,
              encryptedCertificate,
              encryptedCertificateChain,
              issuer: crossSignedCertObj.issuer,
              serialNumber: crossSignedCertObj.serialNumber,
              publicKeyFingerprint: getPublicKeyFingerprint(crossSignedCertObj),
              notBefore: crossSignedCertObj.notBefore,
              notAfter: crossSignedCertObj.notAfter,
              maxPathLength
            }
          ],
          "caId",
          tx
        );

        return {
          replacedCrossSignedCert: existingCrossSignedCert,
          crossSignedCert: upsertedCrossSignedCert
        };
      }
    );

    return {
      ca: expandInternalCa(ca),
      replacedSerialNumber: replacedCrossSignedCert?.serialNumber,
      crossSignedCertificate: {
        ...$toCrossSignedCertMetadata(crossSignedCert),
        certificate: crossSignedCertObj.toString("pem"),
        certificateChain: crossSignedCertChainPem
      }
    };
  };

  const getCaCrossSignedCert = async ({ caId, actor }: TGetCaCrossSignedCertDTO) => {
    const ca = await $getInternalCaInActorOrg(caId, actor.org.id);

    if (pkiResourcePermissionService) {
      const resourcePermission = await pkiResourcePermissionService.getResourcePermission({
        actor,
        projectId: ca.projectId,
        resourceType: ResourceType.CertificateAuthority,
        resourceId: ca.id
      });
      resourcePermission.assert({
        action: PkiResourcePermissionActions.Read,
        subject: PkiResourcePermissionSub.CertificateAuthority
      });
    } else {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: ca.projectId,
        type: ProjectType.CertificateManager
      });

      permission.assert({
        action: ProjectPermissionCertificateAuthorityActions.Read,
        subject: ProjectPermissionSub.CertificateAuthorities,
        fields: { name: ca.name }
      });
    }

    const crossSignedCert = await certificateAuthorityCrossSignedCertDAL.findOne({ caId: ca.id });

    return {
      ca: expandInternalCa(ca),
      crossSignedCertificate: crossSignedCert ? await $decryptCaCrossSignedCert(ca.projectId, crossSignedCert) : null
    };
  };

  const deleteCaCrossSignedCert = async ({ caId, actor }: TDeleteCaCrossSignedCertDTO) => {
    const ca = await $getInternalCaInActorOrg(caId, actor.org.id);

    if (pkiResourcePermissionService) {
      const resourcePermission = await pkiResourcePermissionService.getResourcePermission(
        {
          actor,
          projectId: ca.projectId,
          resourceType: ResourceType.CertificateAuthority,
          resourceId: ca.id
        },
        { readFrom: ReadFrom.Primary }
      );
      resourcePermission.assert({
        action: PkiResourcePermissionActions.Edit,
        subject: PkiResourcePermissionSub.CertificateAuthority
      });
    } else {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: ca.projectId,
        type: ProjectType.CertificateManager
      });

      $assertCanManageCrossSignedCert(permission, ca.name);
    }

    const [deletedCrossSignedCert] = await certificateAuthorityCrossSignedCertDAL.transaction((tx) =>
      certificateAuthorityCrossSignedCertDAL.delete({ caId: ca.id }, tx)
    );
    if (!deletedCrossSignedCert) {
      throw new NotFoundError({ message: `CA '${ca.name}' has no cross-signed certificate` });
    }

    return {
      ca: expandInternalCa(ca),
      crossSignedCertificate: $toCrossSignedCertMetadata(deletedCrossSignedCert)
    };
  };

  return {
    importCaCrossSignedCert,
    getCaCrossSignedCert,
    deleteCaCrossSignedCert
  };
};
