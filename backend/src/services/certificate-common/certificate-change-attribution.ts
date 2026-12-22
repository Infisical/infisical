import type { TActorContext } from "@app/domains/lib/actor-context";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { UserAgentType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";
import { EnrollmentType } from "@app/services/certificate-profile/certificate-profile-types";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { PKI_TEXT_COLUMN_MAX_LENGTH } from "./certificate-constants";

// How a revocation, deletion or renewal reached Infisical. Stored on certificates (revokedVia, deletedVia) and
// certificate requests (requestedVia), so a value is never renamed or reused.
export enum CertificateChangeVia {
  Ui = "ui",
  Api = "api",
  Terraform = "terraform",
  Cli = "cli",
  KubernetesOperator = "kubernetes-operator",
  Sdk = "sdk",
  ApprovalRequest = "approval-request",
  AutoRenewal = "auto-renewal",
  ExpiredCertificateCleanup = "expired-certificate-cleanup",
  MicrosoftIntune = "microsoft-intune",
  // Revoked at the certificate authority, outside Infisical, and recorded when Infisical learned of it.
  CertificateAuthority = "certificate-authority",
  // A certificate issued for a code signing signer that never became the signer's certificate.
  CodeSigningCleanup = "code-signing-cleanup",
  Est = "est",
  Scep = "scep",
  MicrosoftAutoenrollment = "microsoft-autoenrollment",
  Mcp = "mcp"
}

// actorId is null for the platform.
export type TCertificateChangeAttribution = {
  actorType: ActorType;
  actorId: string | null;
  via: CertificateChangeVia;
};

// The actor's name as it was when the change was made, so the record still names them after a rename or removal.
export type TStoredCertificateChange = TCertificateChangeAttribution & { actorName: string | null };

type TActorNameDeps = {
  userDAL: Pick<TUserDALFactory, "findById">;
  machineIdentityService: Pick<TIdentityService, "findById">;
};

// The client is read from the User-Agent header, which the client sets, so this names the tool that sent the
// request rather than proving it. Slack never changes a certificate, so it falls back to API.
const VIA_BY_USER_AGENT_TYPE: Partial<Record<UserAgentType, CertificateChangeVia>> = {
  [UserAgentType.WEB]: CertificateChangeVia.Ui,
  [UserAgentType.CLI]: CertificateChangeVia.Cli,
  [UserAgentType.K8_OPERATOR]: CertificateChangeVia.KubernetesOperator,
  [UserAgentType.TERRAFORM]: CertificateChangeVia.Terraform,
  [UserAgentType.PYTHON_SDK]: CertificateChangeVia.Sdk,
  [UserAgentType.NODE_SDK]: CertificateChangeVia.Sdk,
  [UserAgentType.REMOTE_MCP]: CertificateChangeVia.Mcp,
  [UserAgentType.OTHER]: CertificateChangeVia.Api
};

// ACME is absent: an ACME client renews by ordering a new certificate, which nothing links to the one it replaces.
export const CERTIFICATE_CHANGE_VIA_BY_ENROLLMENT_TYPE: Partial<Record<string, CertificateChangeVia>> = {
  [EnrollmentType.EST]: CertificateChangeVia.Est,
  [EnrollmentType.SCEP]: CertificateChangeVia.Scep,
  [EnrollmentType.MICROSOFT_AUTOENROLLMENT]: CertificateChangeVia.MicrosoftAutoenrollment
};

export const getRequestVia = (actor: TActorContext): CertificateChangeVia =>
  VIA_BY_USER_AGENT_TYPE[actor.audit.origin().userAgentType as UserAgentType] ?? CertificateChangeVia.Api;

export const attributeChangeToActor = (
  actor: TActorContext,
  via?: CertificateChangeVia
): TCertificateChangeAttribution => {
  const isMember = actor.principal.type === ActorType.USER || actor.principal.type === ActorType.IDENTITY;
  return {
    actorType: actor.principal.type,
    actorId: isMember ? actor.principal.id : null,
    via: via ?? getRequestVia(actor)
  };
};

export const attributeChangeToPlatform = (via: CertificateChangeVia): TCertificateChangeAttribution => ({
  actorType: ActorType.PLATFORM,
  actorId: null,
  via
});

// An approved action is done by the platform once the request is approved, but it is the requester's action.
export const attributeChangeToApprovalRequester = (approvalRequest: {
  requesterId?: string | null;
  machineIdentityId?: string | null;
}): TCertificateChangeAttribution => {
  if (approvalRequest.requesterId) {
    return {
      actorType: ActorType.USER,
      actorId: approvalRequest.requesterId,
      via: CertificateChangeVia.ApprovalRequest
    };
  }
  if (approvalRequest.machineIdentityId) {
    return {
      actorType: ActorType.IDENTITY,
      actorId: approvalRequest.machineIdentityId,
      via: CertificateChangeVia.ApprovalRequest
    };
  }
  return attributeChangeToPlatform(CertificateChangeVia.ApprovalRequest);
};

export const resolveCertificateActorName = async (
  { userDAL, machineIdentityService }: TActorNameDeps,
  actorType?: string | null,
  actorId?: string | null
) => {
  if (!actorId) return null;

  if (actorType === ActorType.USER) {
    const user = await userDAL.findById(actorId);
    if (!user) return null;
    return [user.firstName, user.lastName].filter(Boolean).join(" ") || user.email || user.username;
  }

  if (actorType === ActorType.IDENTITY) {
    const identity = await machineIdentityService.findById(actorId);
    return identity?.name ?? null;
  }

  return null;
};

// Reads outside any transaction. The name only labels the change, so failing to read it doesn't stop the change. A
// change that already carries a name (recorded when it was requested) keeps it.
export const toStoredCertificateChange = async (
  deps: TActorNameDeps,
  change: TCertificateChangeAttribution | TStoredCertificateChange
): Promise<TStoredCertificateChange> => {
  const actorName =
    "actorName" in change
      ? change.actorName
      : await resolveCertificateActorName(deps, change.actorType, change.actorId).catch((error) => {
          logger.warn(
            error,
            `Failed to read the name of the actor changing a certificate [actorType=${change.actorType}]`
          );
          return null;
        });
  return {
    actorType: change.actorType,
    actorId: change.actorId,
    via: change.via,
    actorName: actorName ? actorName.slice(0, PKI_TEXT_COLUMN_MAX_LENGTH) : null
  };
};
