import { Knex } from "knex";

import { ProjectType } from "@app/db/schemas";
import {
  ApplicationCertificatePermissionActions,
  ApplicationPermissionSub,
  TApplicationPermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import {
  ProjectPermissionCertificateActions,
  ProjectPermissionSub,
  ProjectPermission,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { TResourceMetadataDALFactory } from "../resource-metadata/resource-metadata-dal";

// ACME, EST, SCEP and MS autoenrollment clients hold no project permissions, so they're checked against their
// profile instead of the permission functions.
export type TCertificateEnrollmentActor = {
  type:
    | ActorType.ACME_ACCOUNT
    | ActorType.EST_ACCOUNT
    | ActorType.SCEP_ACCOUNT
    | ActorType.MICROSOFT_AUTOENROLLMENT_ACCOUNT;
  // The ACME account, or the profile for EST, SCEP and Microsoft autoenrollment.
  id: string;
  orgId: string;
};

export type TCertificateIssuanceCaller =
  | { actor: TActorContext; enrollment?: undefined }
  | { actor?: undefined; enrollment: TCertificateEnrollmentActor };

// For writing issuance records (requester, telemetry, metadata org).
export const flatActorOfCaller = (caller: TCertificateIssuanceCaller) =>
  caller.actor
    ? { actor: caller.actor.principal.type, actorId: caller.actor.principal.id, actorOrgId: caller.actor.org.id }
    : { actor: caller.enrollment.type, actorId: caller.enrollment.id, actorOrgId: caller.enrollment.orgId };

type TCertificateSubjectFields = {
  id: string;
  projectId: string;
  applicationId?: string | null;
  commonName?: string | null;
  altNames?: string | null;
  serialNumber?: string | null;
};

type TAssertCanEditCertificateDTO = {
  certificate: TCertificateSubjectFields;
  actor: TActorContext;
  projectPermissionService: TProjectPermissionService;
  applicationPermissionService: TApplicationPermissionService;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find">;
  tx?: Knex;
};

const assertCertificatePermission = async ({
  certificate,
  actor,
  projectPermissionService,
  applicationPermissionService,
  resourceMetadataDAL,
  tx,
  resourceAction,
  projectAction,
  extraSubjectFields
}: TAssertCanEditCertificateDTO & {
  resourceAction: ApplicationCertificatePermissionActions;
  projectAction: ProjectPermissionCertificateActions;
  extraSubjectFields?: Record<string, string | undefined>;
}): Promise<{
  certMetadata: { key: string; value: string }[];
  projectPermission?: ProjectPermission;
}> => {
  if (certificate.applicationId) {
    const permission = await applicationPermissionService.getApplicationPermission({
      actor,
      projectId: certificate.projectId,
      applicationId: certificate.applicationId
    });
    permission.assert({ action: resourceAction, subject: ApplicationPermissionSub.Certificates });

    return { certMetadata: [] };
  }

  const metadataRows = await resourceMetadataDAL.find({ certificateId: certificate.id }, { tx });
  const certMetadata = metadataRows.map(({ key, value }) => ({ key, value: value || "" }));

  const permission = await projectPermissionService.getProjectPermission({
    actor,
    projectId: certificate.projectId,
    type: ProjectType.CertificateManager
  });

  permission.assert({
    action: projectAction,
    subject: ProjectPermissionSub.Certificates,
    fields: {
      commonName: certificate.commonName ?? undefined,
      altNames: certificate.altNames?.split(",").map((s) => s.trim()),
      serialNumber: certificate.serialNumber ?? undefined,
      ...extraSubjectFields,
      metadata: certMetadata
    }
  });

  return { certMetadata, projectPermission: permission };
};

export const assertCanEditCertificate = (dto: TAssertCanEditCertificateDTO) =>
  assertCertificatePermission({
    ...dto,
    resourceAction: ApplicationCertificatePermissionActions.Edit,
    projectAction: ProjectPermissionCertificateActions.Edit
  });

type TAssertCanRevokeCertificateDTO = Omit<TAssertCanEditCertificateDTO, "certificate"> & {
  certificate: TCertificateSubjectFields & { friendlyName?: string | null; status?: string | null };
};

export const assertCanRevokeCertificate = async ({ certificate, ...dto }: TAssertCanRevokeCertificateDTO) => {
  await assertCertificatePermission({
    ...dto,
    certificate,
    resourceAction: ApplicationCertificatePermissionActions.Delete,
    projectAction: ProjectPermissionCertificateActions.Delete,
    extraSubjectFields: {
      friendlyName: certificate.friendlyName ?? undefined,
      status: certificate.status ?? undefined
    }
  });
};

export const assertCanDeleteCertificate = async (dto: TAssertCanEditCertificateDTO) => {
  await assertCertificatePermission({
    ...dto,
    resourceAction: ApplicationCertificatePermissionActions.Delete,
    projectAction: ProjectPermissionCertificateActions.Delete
  });
};

// Revoking and deleting a certificate both need Delete. An actor with only the request action may still ask for
// either, so the caller must refuse them unless an approval policy covers the certificate. The backend reads this
// rule here, at request time and when an approved action runs; the certificate list and details pages decide their
// Delete and Revoke actions with it again in getApplicationCertificateAccess (frontend helpers/certificateTable.ts).
const certificateActionAccess = (
  permission: Awaited<ReturnType<TApplicationPermissionService["getApplicationPermission"]>>,
  requestAction: ApplicationCertificatePermissionActions
) => ({
  canActDirectly: permission.can({
    action: ApplicationCertificatePermissionActions.Delete,
    subject: ApplicationPermissionSub.Certificates
  }),
  canRequest: permission.can({ action: requestAction, subject: ApplicationPermissionSub.Certificates })
});

const assertCanActOrRequestApproval = async <T extends TAssertCanEditCertificateDTO>(
  dto: T,
  {
    requestAction,
    assertCanActDirectly
  }: {
    requestAction: ApplicationCertificatePermissionActions;
    assertCanActDirectly: (dto: T) => Promise<void>;
  }
): Promise<boolean> => {
  const { certificate } = dto;
  if (!certificate.applicationId) {
    await assertCanActDirectly(dto);
    return true;
  }

  const permission = await dto.applicationPermissionService.getApplicationPermission({
    actor: dto.actor,
    projectId: certificate.projectId,
    applicationId: certificate.applicationId
  });

  const { canActDirectly, canRequest } = certificateActionAccess(permission, requestAction);
  // Asserted rather than returned, so the refusal carries the denied action.
  if (!canActDirectly && !canRequest) {
    permission.assert({ action: requestAction, subject: ApplicationPermissionSub.Certificates });
  }

  return canActDirectly;
};

// certificateActionAccess answered without throwing, for an actor checked outside their own
// request (the requester of an approved action). An actor with no role in the Application and no project Admin role
// is refused as a PermissionDeniedError, which means they can't ask; any other error is the caller's to handle. The
// caller checks organization access first: here it is read only for an actor outside the project. The Application
// roles are read from the primary, since the approval can follow the actor's removal from the Application or a
// change of their role in it within a replica's lag. The project Admin role is read as usual.
export const canActOrRequestCertificateAction = async ({
  actor,
  projectId,
  applicationId,
  requestAction,
  applicationPermissionService
}: {
  actor: TActorContext;
  projectId: string;
  applicationId: string;
  requestAction: ApplicationCertificatePermissionActions;
  applicationPermissionService: TApplicationPermissionService;
}): Promise<boolean> => {
  let permission: Awaited<ReturnType<TApplicationPermissionService["getApplicationPermission"]>>;
  try {
    permission = await applicationPermissionService.getApplicationPermission(
      { actor, projectId, applicationId },
      { readFrom: ReadFrom.Primary }
    );
  } catch (error) {
    if (error instanceof PermissionDeniedError) return false;
    throw error;
  }
  const { canActDirectly, canRequest } = certificateActionAccess(permission, requestAction);
  return canActDirectly || canRequest;
};

export const assertCanRevokeOrRequestRevocation = async (
  dto: TAssertCanRevokeCertificateDTO
): Promise<{ canRevokeDirectly: boolean }> => ({
  canRevokeDirectly: await assertCanActOrRequestApproval(dto, {
    requestAction: ApplicationCertificatePermissionActions.RequestRevocation,
    assertCanActDirectly: assertCanRevokeCertificate
  })
});

export const assertCanDeleteOrRequestDeletion = async (
  dto: TAssertCanEditCertificateDTO
): Promise<{ canDeleteDirectly: boolean }> => ({
  canDeleteDirectly: await assertCanActOrRequestApproval(dto, {
    requestAction: ApplicationCertificatePermissionActions.RequestDeletion,
    assertCanActDirectly: assertCanDeleteCertificate
  })
});

export const assertCanEditCertificateResult = ({
  projectPermission,
  commonName,
  altNames,
  serialNumber,
  metadata
}: {
  projectPermission: ProjectPermission;
  commonName?: string | null;
  altNames?: string[];
  serialNumber?: string | null;
  metadata: { key: string; value: string }[];
}) => {
  projectPermission.assert({
    action: ProjectPermissionCertificateActions.Edit,
    subject: ProjectPermissionSub.Certificates,
    fields: {
      commonName: commonName ?? undefined,
      altNames,
      serialNumber: serialNumber ?? undefined,
      metadata
    }
  });
};
