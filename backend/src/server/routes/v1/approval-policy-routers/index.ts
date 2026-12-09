import { z } from "zod";

import { AuthMode } from "@app/lib/auth/actor-types";
import { ApprovalPolicyScope, ApprovalPolicyType } from "@app/services/approval-policy/approval-policy-enums";
import { BaseCheckPolicyMatchResponseSchema } from "@app/services/approval-policy/approval-policy-schemas";
import {
  CertDeletionRequestGrantSchema,
  CertDeletionRequestSchema,
  CreateCertDeletionPolicySchema,
  UpdateCertDeletionPolicySchema
} from "@app/services/approval-policy/cert-deletion/cert-deletion-policy-schemas";
import {
  CertRequestPolicyInputsSchema,
  CertRequestPolicySchema,
  CertRequestRequestGrantSchema,
  CertRequestRequestSchema,
  CreateCertRequestPolicySchema,
  UpdateCertRequestPolicySchema
} from "@app/services/approval-policy/cert-request/cert-request-policy-schemas";
import {
  CertRevocationRequestGrantSchema,
  CertRevocationRequestSchema,
  CreateCertRevocationPolicySchema,
  UpdateCertRevocationPolicySchema
} from "@app/services/approval-policy/cert-revocation/cert-revocation-policy-schemas";
import {
  CodeSigningPolicyInputsSchema,
  CodeSigningPolicySchema,
  CodeSigningRequestGrantSchema,
  CodeSigningRequestSchema,
  CreateCodeSigningPolicySchema,
  CreateCodeSigningRequestSchema,
  UpdateCodeSigningPolicySchema
} from "@app/services/approval-policy/code-signing/code-signing-policy-schemas";
import {
  CreatePamAccessPolicySchema,
  CreatePamAccessRequestSchema,
  PamAccessCheckPolicyMatchResponseSchema,
  PamAccessPolicyInputsSchema,
  PamAccessPolicySchema,
  PamAccessRequestGrantSchema,
  PamAccessRequestSchema,
  UpdatePamAccessPolicySchema
} from "@app/services/approval-policy/pam-access/pam-access-policy-schemas";
import {
  CertificateActionPolicyInputsSchema,
  CertificateActionPolicySchema
} from "@app/services/approval-policy/pki-approvers/certificate-action-policy-schemas";

import { registerApprovalPolicyEndpoints, registerAutoApprovalEndpoints } from "./approval-policy-endpoints";

export const APPROVAL_POLICY_REGISTER_ROUTER_MAP: Partial<
  Record<ApprovalPolicyType, (server: FastifyZodProvider) => Promise<void>>
> = {
  [ApprovalPolicyType.PamAccess]: async (server: FastifyZodProvider) => {
    registerApprovalPolicyEndpoints({
      server,
      policyType: ApprovalPolicyType.PamAccess,
      createPolicySchema: CreatePamAccessPolicySchema,
      updatePolicySchema: UpdatePamAccessPolicySchema,
      policyResponseSchema: PamAccessPolicySchema,
      createRequestSchema: CreatePamAccessRequestSchema,
      requestResponseSchema: PamAccessRequestSchema,
      grantResponseSchema: PamAccessRequestGrantSchema,
      inputsSchema: PamAccessPolicyInputsSchema,
      checkPolicyMatchResponseSchema: PamAccessCheckPolicyMatchResponseSchema,
      requestAuthModes: [AuthMode.JWT, AuthMode.OAUTH]
    });
  },
  [ApprovalPolicyType.CertRequest]: async (server: FastifyZodProvider) => {
    registerApprovalPolicyEndpoints({
      server,
      policyType: ApprovalPolicyType.CertRequest,
      createPolicySchema: CreateCertRequestPolicySchema,
      updatePolicySchema: UpdateCertRequestPolicySchema,
      policyResponseSchema: CertRequestPolicySchema,
      requestResponseSchema: CertRequestRequestSchema,
      grantResponseSchema: CertRequestRequestGrantSchema,
      inputsSchema: CertRequestPolicyInputsSchema,
      checkPolicyMatchResponseSchema: BaseCheckPolicyMatchResponseSchema,
      // Certificate approval requests are only ever opened server-side by the issuance flow
      // (certificate-v3-service -> createRequestFromPolicy), atomically with the certificate
      // request row they gate. There is no caller-driven path: a request cannot be opened
      // before its certificate request row exists, and once it exists the row already carries
      // its own approval request. Exposing creation would let a caller pick which policy gates
      // a certificate request they did not create, so it stays off.
      allowRequestCreation: false
    });
  },
  [ApprovalPolicyType.CertRevocation]: async (server: FastifyZodProvider) => {
    registerApprovalPolicyEndpoints({
      server,
      policyType: ApprovalPolicyType.CertRevocation,
      createPolicySchema: CreateCertRevocationPolicySchema,
      updatePolicySchema: UpdateCertRevocationPolicySchema,
      policyResponseSchema: CertificateActionPolicySchema,
      requestResponseSchema: CertRevocationRequestSchema,
      grantResponseSchema: CertRevocationRequestGrantSchema,
      inputsSchema: CertificateActionPolicyInputsSchema,
      checkPolicyMatchResponseSchema: BaseCheckPolicyMatchResponseSchema,
      // Revocation requests are opened only by the revoke endpoints, atomically with the certificate they
      // hold, so a caller can't pick which policy gates a revocation or open one for a certificate it can't
      // revoke.
      allowRequestCreation: false
    });
  },
  [ApprovalPolicyType.CertDeletion]: async (server: FastifyZodProvider) => {
    registerApprovalPolicyEndpoints({
      server,
      policyType: ApprovalPolicyType.CertDeletion,
      createPolicySchema: CreateCertDeletionPolicySchema,
      updatePolicySchema: UpdateCertDeletionPolicySchema,
      policyResponseSchema: CertificateActionPolicySchema,
      requestResponseSchema: CertDeletionRequestSchema,
      grantResponseSchema: CertDeletionRequestGrantSchema,
      inputsSchema: CertificateActionPolicyInputsSchema,
      checkPolicyMatchResponseSchema: BaseCheckPolicyMatchResponseSchema,
      // Deletion requests are opened only by the delete endpoints, atomically with the certificate they hold, so a
      // caller can't pick which policy gates a deletion or open one for a certificate it can't delete.
      allowRequestCreation: false
    });
  },
  [ApprovalPolicyType.CertCodeSigning]: async (server: FastifyZodProvider) => {
    registerApprovalPolicyEndpoints({
      server,
      policyType: ApprovalPolicyType.CertCodeSigning,
      createPolicySchema: CreateCodeSigningPolicySchema,
      updatePolicySchema: UpdateCodeSigningPolicySchema,
      policyResponseSchema: CodeSigningPolicySchema,
      createRequestSchema: CreateCodeSigningRequestSchema,
      requestResponseSchema: CodeSigningRequestSchema,
      grantResponseSchema: CodeSigningRequestGrantSchema,
      inputsSchema: CodeSigningPolicyInputsSchema,
      checkPolicyMatchResponseSchema: BaseCheckPolicyMatchResponseSchema
    });
  },
  // Secret change policies keep their own CRUD under /v2/secret-approvals; only the rule builder's lookups live here
  [ApprovalPolicyType.SecretChange]: async (server: FastifyZodProvider) => {
    registerAutoApprovalEndpoints({
      server,
      policyType: ApprovalPolicyType.SecretChange,
      scopeSchema: z.literal(ApprovalPolicyScope.Project),
      handlers: {
        getCatalog: ({ scopeId }, actor) =>
          server.services.secretChangePolicy.getAutoApprovalCatalog({ actor, projectId: scopeId }),
        listOptions: ({ scopeId, scope: _scope, ...query }, actor) =>
          server.services.secretChangePolicy.listAutoApprovalOptions({ ...query, actor, projectId: scopeId })
      }
    });
  }
};
