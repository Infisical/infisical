import { z } from "zod";

import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  type TApprovalPolicyRouterConfig
} from "@app/domains/platform/approvals/ce/module";
import { AuthMode } from "@app/lib/auth/actor-types";
import { BaseCheckPolicyMatchResponseSchema } from "@app/services/approval-policy/approval-policy-schemas";
import { getApprovalRequestSubjectMetadata } from "@app/services/approval-policy/approval-request-fns";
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

// What each policy type's endpoints accept and return; the Approvals domain's router registers them.
export const approvalPolicyRouterConfig = (server: FastifyZodProvider): TApprovalPolicyRouterConfig => ({
  getRequestSubjectMetadata: getApprovalRequestSubjectMetadata,
  types: {
    [ApprovalPolicyType.PamAccess]: {
      endpoints: "all",
      config: {
        createPolicySchema: CreatePamAccessPolicySchema,
        updatePolicySchema: UpdatePamAccessPolicySchema,
        policyResponseSchema: PamAccessPolicySchema,
        createRequestSchema: CreatePamAccessRequestSchema,
        requestResponseSchema: PamAccessRequestSchema,
        grantResponseSchema: PamAccessRequestGrantSchema,
        inputsSchema: PamAccessPolicyInputsSchema,
        checkPolicyMatchResponseSchema: PamAccessCheckPolicyMatchResponseSchema,
        requestAuthModes: [AuthMode.JWT, AuthMode.OAUTH]
      }
    },
    [ApprovalPolicyType.CertRequest]: {
      endpoints: "all",
      config: {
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
      }
    },
    [ApprovalPolicyType.CertRevocation]: {
      endpoints: "all",
      config: {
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
      }
    },
    [ApprovalPolicyType.CertDeletion]: {
      endpoints: "all",
      config: {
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
      }
    },
    [ApprovalPolicyType.CertCodeSigning]: {
      endpoints: "all",
      config: {
        createPolicySchema: CreateCodeSigningPolicySchema,
        updatePolicySchema: UpdateCodeSigningPolicySchema,
        policyResponseSchema: CodeSigningPolicySchema,
        createRequestSchema: CreateCodeSigningRequestSchema,
        requestResponseSchema: CodeSigningRequestSchema,
        grantResponseSchema: CodeSigningRequestGrantSchema,
        inputsSchema: CodeSigningPolicyInputsSchema,
        checkPolicyMatchResponseSchema: BaseCheckPolicyMatchResponseSchema
      }
    },
    // Secret change policies keep their own CRUD under /v2/secret-approvals; only the rule builder's lookups live here
    [ApprovalPolicyType.SecretChange]: {
      endpoints: "auto-approval",
      config: {
        scopeSchema: z.literal(ApprovalPolicyScope.Project),
        handlers: {
          getCatalog: ({ scopeId }, actor) =>
            server.services.secretChangePolicy.getAutoApprovalCatalog({ actor, projectId: scopeId }),
          listOptions: ({ scopeId, scope: _scope, ...query }, actor) =>
            server.services.secretChangePolicy.listAutoApprovalOptions({ ...query, actor, projectId: scopeId })
        }
      }
    }
  }
});
