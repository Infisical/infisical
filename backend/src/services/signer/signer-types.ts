import RE2 from "re2";
import { z } from "zod";

import { SigningAlgorithm } from "@app/lib/crypto/sign/types";
import { OrderByDirection, TActorInput } from "@app/lib/types";

import {
  TCodeSigningRequestScopeInput,
  TCodeSigningScope
} from "../approval-policy/code-signing/code-signing-policy-types";
import { CaType } from "../certificate-authority/certificate-authority-enums";
import { CertKeyAlgorithm, CrlReason } from "../certificate/certificate-types";
import { CertKeySource, SignerOrderBy, SignerStatus, SigningOperationStatus } from "./signer-enums";

type TActorPermission = TActorInput;

export type TCreateSignerMemberInput = {
  kind: "user" | "identity" | "group";
  id: string;
  role: string;
};

export type TCreateSignerApprovalPolicyInput = {
  steps: TSignerPolicyStepInput[];
  constraints?: TSignerPolicyConstraints;
};

export type TSignerCertificateInput = {
  keySource?: CertKeySource;
  hsmConnectorId?: string;
  hsmKeyLabel?: string;
  hsmKeyId?: string;
};

export type TSignerExternalConfigurationInput = {
  caType?: CaType.DIGICERT | CaType.ADCS;
  reissueFromExternalOrderId?: string;
  importFromExternalOrderId?: string;
  template?: string;
};

const RE_NO_NEWLINES = new RE2("^[^\\r\\n]+$");

export const SignerExternalCaConfigSchema = z.discriminatedUnion("caType", [
  z.object({
    caType: z.literal(CaType.ADCS),
    template: z
      .string()
      .trim()
      .min(1)
      .refine((v) => RE_NO_NEWLINES.test(v), "Template name must not contain newline characters")
      .optional()
  })
]);

export type TSignerExternalCaConfig = z.infer<typeof SignerExternalCaConfigSchema>;

export type TCreateSignerDTO = {
  name: string;
  description?: string;
  caId?: string;
  commonName?: string;
  certificateTtlDays?: number;
  certificateRenewBeforeDays?: number | null;
  keyAlgorithm?: CertKeyAlgorithm;
  certificateId?: string;
  approvalPolicyId?: string;
  members?: TCreateSignerMemberInput[];
  approvalPolicy?: TCreateSignerApprovalPolicyInput;
  certificate?: TSignerCertificateInput;
  externalConfiguration?: TSignerExternalConfigurationInput;
  projectId: string;
} & TActorInput;

export type TUpdateSignerDTO = {
  signerId: string;
  name?: string;
  description?: string | null;
  certificateRenewBeforeDays?: number | null;
} & TActorPermission;

export type TDeleteSignerDTO = {
  signerId: string;
} & TActorPermission;

export type TGetSignerDTO = {
  signerId: string;
} & TActorPermission;

export type TListSignersDTO = {
  offset?: number;
  limit?: number;
  search?: string;
  orderBy?: SignerOrderBy;
  orderDirection?: OrderByDirection;
  projectId: string;
} & TActorInput;

export type TSignDataDTO = {
  signerId: string;
  data: string;
  signingAlgorithm: SigningAlgorithm;
  isDigest: boolean;
  actorName?: string;
  clientMetadata?: {
    tool?: string;
    signingApplication?: string;
    hostname?: string;
    command?: string;
    osUsername?: string;
    signingApplicationHash?: string;
  };
  ipAddress?: string;
} & TActorPermission;

export type TGetPublicKeyDTO = {
  signerId: string;
} & TActorPermission;

export enum SigningActivityRange {
  SevenDays = "7d",
  ThirtyDays = "30d",
  SixMonths = "6m"
}

export enum SigningActivityOrderBy {
  Total = "total",
  Failed = "failed"
}

export const MAX_SIGNING_ACTIVITY_SIGNERS = 7;

export type TGetSigningActivityTrendDTO = {
  range: SigningActivityRange;
  signerId?: string;
  signerIds?: string[];
  projectId: string;
} & TActorInput;

export type TGetSigningActivityBySignerDTO = {
  range: SigningActivityRange;
  signerIds?: string[];
  orderBy: SigningActivityOrderBy;
  orderDirection: OrderByDirection;
  projectId: string;
} & TActorInput;

export type TListSigningOperationsDTO = {
  signerId: string;
  offset?: number;
  limit?: number;
  status?: SigningOperationStatus;
} & TActorPermission;

export type TGetSigningOperationDTO = {
  signerId: string;
  operationId: string;
} & TActorPermission;

export type TEnableSignerDTO = {
  signerId: string;
} & TActorPermission;

export type TDisableSignerDTO = {
  signerId: string;
} & TActorPermission;

export type TReissueCertificateDTO = {
  signerId: string;
  caId: string;
  commonName?: string;
  certificateTtlDays?: number;
  keyAlgorithm?: CertKeyAlgorithm;
  certificate?: TSignerCertificateInput;
  externalConfiguration?: TSignerExternalConfigurationInput;
} & TActorPermission;

export type TRenewCertificateDTO = {
  signerId: string;
} & TActorPermission;

export type TRevokeSignerCertificateDTO = {
  signerId: string;
  revocationReason: CrlReason;
} & TActorPermission;

export type TImportCertificateDTO = {
  signerId: string;
  caId: string;
  externalOrderId: string;
  certificate: { hsmConnectorId: string; hsmKeyLabel: string; hsmKeyId?: string };
  certificateRenewBeforeDays?: number | null;
} & TActorPermission;

export type TCheckCertificateImportDTO = {
  projectId: string;
  caId: string;
  externalOrderId: string;
  certificate: { hsmConnectorId: string; hsmKeyLabel: string; hsmKeyId?: string };
} & TActorPermission;

export type TExportCertificateDTO = {
  signerId: string;
} & TActorPermission;

export type TSignerPolicyStepInput = {
  stepNumber: number;
  name?: string | null;
  requiredApprovals: number;
  approverUserIds: string[];
  approverGroupIds?: string[];
};

export type TSignerPolicyConstraints = {
  maxSignings?: number | null;
  maxWindowDuration?: string | null;
};

export type TGetSignerPolicyDTO = {
  signerId: string;
} & TActorPermission;

export type TUpdateSignerPolicyDTO = {
  signerId: string;
  steps: TSignerPolicyStepInput[];
  constraints?: TSignerPolicyConstraints;
} & TActorPermission;

export type TSignerRequestStatusFilter = "pending" | "approved" | "expired" | "revoked";

export type TListSignerRequestsDTO = {
  signerId: string;
  statuses?: TSignerRequestStatusFilter[];
  offset?: number;
  limit?: number;
} & TActorPermission;

export type TRequestToSignDTO = {
  signerId: string;
  justification: string;
  requestedSignings?: number;
  requestedWindowDuration?: string;
  scope?: TCodeSigningRequestScopeInput;
  ipAddress?: string;
} & TActorPermission;

export type TPreApproveSigningDTO = {
  signerId: string;
  granteeUserId?: string;
  granteeIdentityId?: string;
  justification: string;
  requestedSignings?: number;
  requestedWindowDuration?: string;
  scope?: TCodeSigningScope;
} & TActorPermission;

export type TRevokeSignerRequestDTO = {
  signerId: string;
  requestId: string;
} & TActorPermission;

export type { SignerStatus };
