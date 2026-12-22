import {
  BotIcon,
  EyeIcon,
  KeyRoundIcon,
  type LucideIcon,
  PencilIcon,
  ServerIcon,
  Share2Icon,
  UsersIcon
} from "lucide-react";
import picomatch from "picomatch";
import { z } from "zod";

import {
  ProjectPermissionActions,
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionAgentVaultHookActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionAgentVaultVariableActions,
  ProjectPermissionCertificateActions,
  ProjectPermissionCertificateAuthorityActions,
  ProjectPermissionCertificatePolicyActions,
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionCmekActions,
  ProjectPermissionSub
} from "@app/context";
import {
  PermissionConditionOperators,
  ProjectPermissionAppConnectionActions,
  ProjectPermissionApplicationActions,
  ProjectPermissionApprovalRequestActions,
  ProjectPermissionApprovalRequestGrantActions,
  ProjectPermissionAuditLogsActions,
  ProjectPermissionCodeSigningActions,
  ProjectPermissionCommitsActions,
  ProjectPermissionDynamicSecretActions,
  ProjectPermissionGroupActions,
  ProjectPermissionHoneyTokenActions,
  ProjectPermissionHsmConnectorActions,
  ProjectPermissionIacRunActions,
  ProjectPermissionIacSettingsActions,
  ProjectPermissionIacStateActions,
  ProjectPermissionIacVariableActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionInsightsActions,
  ProjectPermissionKmipActions,
  ProjectPermissionMemberActions,
  ProjectPermissionPkiCertificateInstallationActions,
  ProjectPermissionPkiDiscoveryActions,
  ProjectPermissionPkiSubscriberActions,
  ProjectPermissionPkiSyncActions,
  ProjectPermissionPkiTemplateActions,
  ProjectPermissionProjectFolderGrantActions,
  ProjectPermissionProxiedServiceActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSecretApprovalRequestActions,
  ProjectPermissionSecretEventActions,
  ProjectPermissionSecretFolderActions,
  ProjectPermissionSecretRotationActions,
  ProjectPermissionSecretScanningConfigActions,
  ProjectPermissionSecretScanningDataSourceActions,
  ProjectPermissionSecretScanningFindingActions,
  ProjectPermissionSecretSyncActions,
  TPermissionCondition,
  TPermissionConditionOperators
} from "@app/context/ProjectPermissionContext/types";
import { isInfisicalCloud } from "@app/helpers/platform";
import { ProjectType } from "@app/hooks/api/projects/types";
import { TProjectPermission } from "@app/hooks/api/roles/types";

const GeneralPolicyActionSchema = z.object({
  read: z.boolean().optional(),
  edit: z.boolean().optional(),
  delete: z.boolean().optional(),
  create: z.boolean().optional()
});

const AuditLogsPolicyActionSchema = z.object({
  [ProjectPermissionAuditLogsActions.Read]: z.boolean().optional(),
  [ProjectPermissionAuditLogsActions.Edit]: z.boolean().optional()
});

const InsightsPolicyActionSchema = z.object({
  [ProjectPermissionInsightsActions.Read]: z.boolean().optional(),
  [ProjectPermissionInsightsActions.GenerateReport]: z.boolean().optional(),
  [ProjectPermissionInsightsActions.DeleteReport]: z.boolean().optional()
});

const HoneyTokenPolicyActionSchema = z.object({
  [ProjectPermissionHoneyTokenActions.Read]: z.boolean().optional(),
  [ProjectPermissionHoneyTokenActions.ReadCredentials]: z.boolean().optional(),
  [ProjectPermissionHoneyTokenActions.Create]: z.boolean().optional(),
  [ProjectPermissionHoneyTokenActions.Edit]: z.boolean().optional(),
  [ProjectPermissionHoneyTokenActions.Reset]: z.boolean().optional(),
  [ProjectPermissionHoneyTokenActions.Revoke]: z.boolean().optional()
});

const ProxiedServicePolicyActionSchema = z.object({
  [ProjectPermissionProxiedServiceActions.Read]: z.boolean().optional(),
  [ProjectPermissionProxiedServiceActions.Create]: z.boolean().optional(),
  [ProjectPermissionProxiedServiceActions.Edit]: z.boolean().optional(),
  [ProjectPermissionProxiedServiceActions.Delete]: z.boolean().optional(),
  [ProjectPermissionProxiedServiceActions.Proxy]: z.boolean().optional(),
  [ProjectPermissionProxiedServiceActions.ReportUsage]: z.boolean().optional()
});

const CertificatePolicyActionSchema = z.object({
  [ProjectPermissionCertificateActions.Create]: z.boolean().optional(),
  [ProjectPermissionCertificateActions.Delete]: z.boolean().optional(),
  [ProjectPermissionCertificateActions.Edit]: z.boolean().optional(),
  [ProjectPermissionCertificateActions.Read]: z.boolean().optional(),
  [ProjectPermissionCertificateActions.ReadPrivateKey]: z.boolean().optional(),
  [ProjectPermissionCertificateActions.Import]: z.boolean().optional()
});

const CertificateAuthorityPolicyActionSchema = z.object({
  [ProjectPermissionCertificateAuthorityActions.Create]: z.boolean().optional(),
  [ProjectPermissionCertificateAuthorityActions.Delete]: z.boolean().optional(),
  [ProjectPermissionCertificateAuthorityActions.Edit]: z.boolean().optional(),
  [ProjectPermissionCertificateAuthorityActions.Read]: z.boolean().optional(),
  [ProjectPermissionCertificateAuthorityActions.IssueCACertificate]: z.boolean().optional(),
  [ProjectPermissionCertificateAuthorityActions.SignIntermediate]: z.boolean().optional()
});

const SecretPolicyActionSchema = z.object({
  [ProjectPermissionSecretActions.DescribeAndReadValue]: z.boolean().optional(), // existing read, gives both describe and read value
  [ProjectPermissionSecretActions.DescribeSecret]: z.boolean().optional(),
  [ProjectPermissionSecretActions.ReadValue]: z.boolean().optional(),
  [ProjectPermissionSecretActions.Edit]: z.boolean().optional(),
  [ProjectPermissionSecretActions.Delete]: z.boolean().optional(),
  [ProjectPermissionSecretActions.Create]: z.boolean().optional(),
  [ProjectPermissionSecretActions.Subscribe]: z.boolean().optional()
});

const ApprovalPolicyActionSchema = z.object({
  [ProjectPermissionActions.Read]: z.boolean().optional(),
  [ProjectPermissionActions.Edit]: z.boolean().optional(),
  [ProjectPermissionActions.Delete]: z.boolean().optional(),
  [ProjectPermissionActions.Create]: z.boolean().optional()
});

const CmekPolicyActionSchema = z.object({
  [ProjectPermissionCmekActions.Read]: z.boolean().optional(),
  [ProjectPermissionCmekActions.Edit]: z.boolean().optional(),
  [ProjectPermissionCmekActions.Delete]: z.boolean().optional(),
  [ProjectPermissionCmekActions.Create]: z.boolean().optional(),
  [ProjectPermissionCmekActions.Encrypt]: z.boolean().optional(),
  [ProjectPermissionCmekActions.Decrypt]: z.boolean().optional(),
  [ProjectPermissionCmekActions.Sign]: z.boolean().optional(),
  [ProjectPermissionCmekActions.Verify]: z.boolean().optional(),
  [ProjectPermissionCmekActions.GenerateMac]: z.boolean().optional(),
  [ProjectPermissionCmekActions.VerifyMac]: z.boolean().optional(),
  [ProjectPermissionCmekActions.Encapsulate]: z.boolean().optional(),
  [ProjectPermissionCmekActions.Decapsulate]: z.boolean().optional(),
  [ProjectPermissionCmekActions.Rotate]: z.boolean().optional(),
  [ProjectPermissionCmekActions.ExportPrivateKey]: z.boolean().optional(),
  [ProjectPermissionCmekActions.PublishPublicKey]: z.boolean().optional()
});

const DynamicSecretPolicyActionSchema = z.object({
  [ProjectPermissionDynamicSecretActions.ReadRootCredential]: z.boolean().optional(),
  [ProjectPermissionDynamicSecretActions.EditRootCredential]: z.boolean().optional(),
  [ProjectPermissionDynamicSecretActions.DeleteRootCredential]: z.boolean().optional(),
  [ProjectPermissionDynamicSecretActions.CreateRootCredential]: z.boolean().optional(),
  [ProjectPermissionDynamicSecretActions.Lease]: z.boolean().optional()
});

const SecretSyncPolicyActionSchema = z.object({
  [ProjectPermissionSecretSyncActions.Read]: z.boolean().optional(),
  [ProjectPermissionSecretSyncActions.Create]: z.boolean().optional(),
  [ProjectPermissionSecretSyncActions.Edit]: z.boolean().optional(),
  [ProjectPermissionSecretSyncActions.Delete]: z.boolean().optional(),
  [ProjectPermissionSecretSyncActions.SyncSecrets]: z.boolean().optional(),
  [ProjectPermissionSecretSyncActions.ImportSecrets]: z.boolean().optional(),
  [ProjectPermissionSecretSyncActions.RemoveSecrets]: z.boolean().optional()
});

const PkiSyncPolicyActionSchema = z.object({
  [ProjectPermissionPkiSyncActions.Read]: z.boolean().optional(),
  [ProjectPermissionPkiSyncActions.Create]: z.boolean().optional(),
  [ProjectPermissionPkiSyncActions.Edit]: z.boolean().optional(),
  [ProjectPermissionPkiSyncActions.Delete]: z.boolean().optional(),
  [ProjectPermissionPkiSyncActions.SyncCertificates]: z.boolean().optional(),
  [ProjectPermissionPkiSyncActions.ImportCertificates]: z.boolean().optional(),
  [ProjectPermissionPkiSyncActions.RemoveCertificates]: z.boolean().optional(),
  [ProjectPermissionPkiSyncActions.SetPostSyncCommand]: z.boolean().optional(),
  [ProjectPermissionPkiSyncActions.SetTargetHost]: z.boolean().optional(),
  [ProjectPermissionPkiSyncActions.SetHealthCheckCommand]: z.boolean().optional()
});

const CommitPolicyActionSchema = z.object({
  [ProjectPermissionCommitsActions.Read]: z.boolean().optional(),
  [ProjectPermissionCommitsActions.PerformRollback]: z.boolean().optional()
});

const SecretRotationPolicyActionSchema = z.object({
  [ProjectPermissionSecretRotationActions.Read]: z.boolean().optional(),
  [ProjectPermissionSecretRotationActions.ReadGeneratedCredentials]: z.boolean().optional(),
  [ProjectPermissionSecretRotationActions.Create]: z.boolean().optional(),
  [ProjectPermissionSecretRotationActions.Edit]: z.boolean().optional(),
  [ProjectPermissionSecretRotationActions.Delete]: z.boolean().optional(),
  [ProjectPermissionSecretRotationActions.RotateSecrets]: z.boolean().optional()
});

const SecretScanningDataSourcePolicyActionSchema = z.object({
  [ProjectPermissionSecretScanningDataSourceActions.Read]: z.boolean().optional(),
  [ProjectPermissionSecretScanningDataSourceActions.Create]: z.boolean().optional(),
  [ProjectPermissionSecretScanningDataSourceActions.Edit]: z.boolean().optional(),
  [ProjectPermissionSecretScanningDataSourceActions.Delete]: z.boolean().optional(),
  [ProjectPermissionSecretScanningDataSourceActions.ReadScans]: z.boolean().optional(),
  [ProjectPermissionSecretScanningDataSourceActions.ReadResources]: z.boolean().optional(),
  [ProjectPermissionSecretScanningDataSourceActions.TriggerScans]: z.boolean().optional()
});

const SecretScanningFindingPolicyActionSchema = z.object({
  [ProjectPermissionSecretScanningFindingActions.Read]: z.boolean().optional(),
  [ProjectPermissionSecretScanningFindingActions.Update]: z.boolean().optional()
});

const SecretScanningConfigPolicyActionSchema = z.object({
  [ProjectPermissionSecretScanningConfigActions.Read]: z.boolean().optional(),
  [ProjectPermissionSecretScanningConfigActions.Update]: z.boolean().optional()
});

const AppConnectionPolicyActionSchema = z.object({
  [ProjectPermissionAppConnectionActions.Create]: z.boolean().optional(),
  [ProjectPermissionAppConnectionActions.Read]: z.boolean().optional(),
  [ProjectPermissionAppConnectionActions.Edit]: z.boolean().optional(),
  [ProjectPermissionAppConnectionActions.Delete]: z.boolean().optional(),
  [ProjectPermissionAppConnectionActions.Connect]: z.boolean().optional(),
  [ProjectPermissionAppConnectionActions.RotateCredentials]: z.boolean().optional()
});

const HsmConnectorPolicyActionSchema = z.object({
  [ProjectPermissionHsmConnectorActions.Read]: z.boolean().optional(),
  [ProjectPermissionHsmConnectorActions.Create]: z.boolean().optional(),
  [ProjectPermissionHsmConnectorActions.Edit]: z.boolean().optional(),
  [ProjectPermissionHsmConnectorActions.Delete]: z.boolean().optional(),
  [ProjectPermissionHsmConnectorActions.Test]: z.boolean().optional(),
  [ProjectPermissionHsmConnectorActions.Attach]: z.boolean().optional()
});

const KmipPolicyActionSchema = z.object({
  [ProjectPermissionKmipActions.ReadClients]: z.boolean().optional(),
  [ProjectPermissionKmipActions.CreateClients]: z.boolean().optional(),
  [ProjectPermissionKmipActions.UpdateClients]: z.boolean().optional(),
  [ProjectPermissionKmipActions.DeleteClients]: z.boolean().optional(),
  [ProjectPermissionKmipActions.GenerateClientCertificates]: z.boolean().optional()
});

const PkiSubscriberPolicyActionSchema = z.object({
  [ProjectPermissionPkiSubscriberActions.Read]: z.boolean().optional(),
  [ProjectPermissionPkiSubscriberActions.Create]: z.boolean().optional(),
  [ProjectPermissionPkiSubscriberActions.Edit]: z.boolean().optional(),
  [ProjectPermissionPkiSubscriberActions.Delete]: z.boolean().optional(),
  [ProjectPermissionPkiSubscriberActions.ListCerts]: z.boolean().optional()
});

const PkiTemplatePolicyActionSchema = z.object({
  [ProjectPermissionPkiTemplateActions.Read]: z.boolean().optional(),
  [ProjectPermissionPkiTemplateActions.Create]: z.boolean().optional(),
  [ProjectPermissionPkiTemplateActions.Edit]: z.boolean().optional(),
  [ProjectPermissionPkiTemplateActions.Delete]: z.boolean().optional(),
  [ProjectPermissionPkiTemplateActions.ListCerts]: z.boolean().optional()
});
const CertificateProfilePolicyActionSchema = z.object({
  [ProjectPermissionCertificateProfileActions.Read]: z.boolean().optional(),
  [ProjectPermissionCertificateProfileActions.Create]: z.boolean().optional(),
  [ProjectPermissionCertificateProfileActions.Edit]: z.boolean().optional(),
  [ProjectPermissionCertificateProfileActions.Delete]: z.boolean().optional(),
  [ProjectPermissionCertificateProfileActions.IssueCert]: z.boolean().optional(),
  [ProjectPermissionCertificateProfileActions.RevealAcmeEabSecret]: z.boolean().optional(),
  [ProjectPermissionCertificateProfileActions.RotateAcmeEabSecret]: z.boolean().optional(),
  [ProjectPermissionCertificateProfileActions.ManageApplicationAttachments]: z.boolean().optional()
});

const CertificatePolicyPolicyActionSchema = z.object({
  [ProjectPermissionCertificatePolicyActions.Read]: z.boolean().optional(),
  [ProjectPermissionCertificatePolicyActions.Create]: z.boolean().optional(),
  [ProjectPermissionCertificatePolicyActions.Edit]: z.boolean().optional(),
  [ProjectPermissionCertificatePolicyActions.Delete]: z.boolean().optional()
});

const SecretEventsPolicyActionSchema = z.object({
  [ProjectPermissionSecretEventActions.SubscribeToCreationEvents]: z.boolean().optional(),
  [ProjectPermissionSecretEventActions.SubscribeToUpdateEvents]: z.boolean().optional(),
  [ProjectPermissionSecretEventActions.SubscribeToDeletionEvents]: z.boolean().optional(),
  [ProjectPermissionSecretEventActions.SubscribeToImportMutationEvents]: z.boolean().optional()
});

const ApprovalRequestPolicyActionSchema = z.object({
  [ProjectPermissionApprovalRequestActions.Read]: z.boolean().optional(),
  [ProjectPermissionApprovalRequestActions.Create]: z.boolean().optional()
});

const ApprovalRequestGrantPolicyActionSchema = z.object({
  [ProjectPermissionApprovalRequestGrantActions.Read]: z.boolean().optional(),
  [ProjectPermissionApprovalRequestGrantActions.Revoke]: z.boolean().optional()
});

const AgentVaultAccessBundlePolicyActionSchema = z.object({
  [ProjectPermissionAgentVaultAccessBundleActions.Read]: z.boolean().optional(),
  [ProjectPermissionAgentVaultAccessBundleActions.Create]: z.boolean().optional(),
  [ProjectPermissionAgentVaultAccessBundleActions.Edit]: z.boolean().optional(),
  [ProjectPermissionAgentVaultAccessBundleActions.Delete]: z.boolean().optional(),
  [ProjectPermissionAgentVaultAccessBundleActions.ManageMembers]: z.boolean().optional(),
  inverted: z.boolean().optional()
});

const AgentVaultSessionPolicyActionSchema = z.object({
  [ProjectPermissionAgentVaultSessionActions.Read]: z.boolean().optional(),
  [ProjectPermissionAgentVaultSessionActions.Create]: z.boolean().optional(),
  [ProjectPermissionAgentVaultSessionActions.Edit]: z.boolean().optional(),
  [ProjectPermissionAgentVaultSessionActions.Revoke]: z.boolean().optional(),
  [ProjectPermissionAgentVaultSessionActions.ReadAny]: z.boolean().optional(),
  [ProjectPermissionAgentVaultSessionActions.EditAny]: z.boolean().optional(),
  [ProjectPermissionAgentVaultSessionActions.RevokeAny]: z.boolean().optional(),
  [ProjectPermissionAgentVaultSessionActions.CreateWithInlineServices]: z.boolean().optional(),
  [ProjectPermissionAgentVaultSessionActions.CreateWithInlineSkills]: z.boolean().optional(),
  inverted: z.boolean().optional()
});

const AgentVaultProxyPolicyActionSchema = z.object({
  [ProjectPermissionAgentVaultProxyActions.Read]: z.boolean().optional(),
  [ProjectPermissionAgentVaultProxyActions.Create]: z.boolean().optional(),
  [ProjectPermissionAgentVaultProxyActions.Edit]: z.boolean().optional(),
  [ProjectPermissionAgentVaultProxyActions.Delete]: z.boolean().optional(),
  [ProjectPermissionAgentVaultProxyActions.IssueToken]: z.boolean().optional(),
  [ProjectPermissionAgentVaultProxyActions.Revoke]: z.boolean().optional(),
  inverted: z.boolean().optional()
});

const AgentVaultSkillPolicyActionSchema = z.object({
  [ProjectPermissionAgentVaultSkillActions.Read]: z.boolean().optional(),
  [ProjectPermissionAgentVaultSkillActions.Create]: z.boolean().optional(),
  [ProjectPermissionAgentVaultSkillActions.Edit]: z.boolean().optional(),
  [ProjectPermissionAgentVaultSkillActions.Delete]: z.boolean().optional(),
  inverted: z.boolean().optional()
});

const AgentVaultHookPolicyActionSchema = z.object({
  [ProjectPermissionAgentVaultHookActions.Read]: z.boolean().optional(),
  [ProjectPermissionAgentVaultHookActions.Create]: z.boolean().optional(),
  [ProjectPermissionAgentVaultHookActions.Edit]: z.boolean().optional(),
  [ProjectPermissionAgentVaultHookActions.Delete]: z.boolean().optional(),
  inverted: z.boolean().optional()
});

const IacRunsPolicyActionSchema = z.object({
  [ProjectPermissionIacRunActions.Read]: z.boolean().optional(),
  [ProjectPermissionIacRunActions.Plan]: z.boolean().optional(),
  [ProjectPermissionIacRunActions.Apply]: z.boolean().optional(),
  [ProjectPermissionIacRunActions.Cancel]: z.boolean().optional(),
  inverted: z.boolean().optional()
});

const IacVariablesPolicyActionSchema = z.object({
  [ProjectPermissionIacVariableActions.Read]: z.boolean().optional(),
  [ProjectPermissionIacVariableActions.Create]: z.boolean().optional(),
  [ProjectPermissionIacVariableActions.Edit]: z.boolean().optional(),
  [ProjectPermissionIacVariableActions.Delete]: z.boolean().optional(),
  [ProjectPermissionIacVariableActions.ManageEnvironment]: z.boolean().optional(),
  inverted: z.boolean().optional()
});

const IacStatePolicyActionSchema = z.object({
  [ProjectPermissionIacStateActions.Read]: z.boolean().optional(),
  [ProjectPermissionIacStateActions.ReadRaw]: z.boolean().optional(),
  [ProjectPermissionIacStateActions.Lock]: z.boolean().optional(),
  [ProjectPermissionIacStateActions.ForceUnlock]: z.boolean().optional(),
  [ProjectPermissionIacStateActions.Import]: z.boolean().optional(),
  inverted: z.boolean().optional()
});

const IacSettingsPolicyActionSchema = z.object({
  [ProjectPermissionIacSettingsActions.Read]: z.boolean().optional(),
  [ProjectPermissionIacSettingsActions.Edit]: z.boolean().optional(),
  inverted: z.boolean().optional()
});

const AgentVaultVariablePolicyActionSchema = z.object({
  [ProjectPermissionAgentVaultVariableActions.Read]: z.boolean().optional(),
  [ProjectPermissionAgentVaultVariableActions.Create]: z.boolean().optional(),
  [ProjectPermissionAgentVaultVariableActions.Edit]: z.boolean().optional(),
  [ProjectPermissionAgentVaultVariableActions.Delete]: z.boolean().optional(),
  [ProjectPermissionAgentVaultVariableActions.ReadValue]: z.boolean().optional(),
  inverted: z.boolean().optional()
});

const ProjectFolderGrantPolicyActionSchema = z.object({
  [ProjectPermissionProjectFolderGrantActions.ReadGrant]: z.boolean().optional(),
  [ProjectPermissionProjectFolderGrantActions.CreateGrant]: z.boolean().optional(),
  [ProjectPermissionProjectFolderGrantActions.RevokeGrant]: z.boolean().optional()
});

const SecretFolderPolicyActionSchema = GeneralPolicyActionSchema.extend({
  [ProjectPermissionSecretFolderActions.ManageAccess]: z.boolean().optional()
});

const SecretApprovalRequestPolicyActionSchema = z.object({
  [ProjectPermissionSecretApprovalRequestActions.Read]: z.boolean().optional()
});

const SecretRollbackPolicyActionSchema = z.object({
  read: z.boolean().optional(),
  create: z.boolean().optional()
});

const WorkspacePolicyActionSchema = z.object({
  edit: z.boolean().optional(),
  delete: z.boolean().optional()
});

type SubjectValidationConfig = {
  allowedSubjects?: Set<string>;
  forbiddenSubjects?: Set<string>;
  globPattern?: string;
};

const validateAssignableActionFormat = (
  value: string,
  config: SubjectValidationConfig | null
): string | null => {
  const colonIndex = value.indexOf(":");
  if (colonIndex === -1 || colonIndex === 0 || colonIndex === value.length - 1) {
    return "Must follow format {subject}:{action} (e.g., secrets:describeSecret)";
  }
  const subject = value.slice(0, colonIndex).trim();
  const action = value.slice(colonIndex + 1).trim();
  if (!subject || !action) {
    return "Must follow format {subject}:{action} (e.g., secrets:describeSecret)";
  }
  if (config?.forbiddenSubjects?.has(subject)) {
    return `Subject "${subject}" is forbidden by the assignable subject condition`;
  }
  if (config?.allowedSubjects && !config.allowedSubjects.has(subject)) {
    return `Subject "${subject}" is not in the assignable subject list`;
  }
  if (config?.globPattern && !picomatch.isMatch(subject, config.globPattern)) {
    return `Subject "${subject}" does not match the assignable subject pattern "${config.globPattern}"`;
  }
  return null;
};

const ConditionSchema = z
  .object({
    operator: z.string(),
    lhs: z.string(),
    rhs: z.string().min(1)
  })
  .array()
  .optional()
  .default([])
  .superRefine((conditions, ctx) => {
    const lhsOperatorSet = new Set<string>();

    conditions.forEach((el, index) => {
      const { lhs, operator, rhs } = el;

      const key = `${lhs}-${operator}`;
      if (lhsOperatorSet.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Duplicate operator found for this condition",
          path: [index, "lhs"]
        });
      }
      lhsOperatorSet.add(key);

      if (lhs === "secretPath" && operator !== PermissionConditionOperators.$GLOB) {
        const isValid =
          operator === PermissionConditionOperators.$IN
            ? rhs.split(",").every((i) => i.trim().startsWith("/"))
            : rhs.trim().startsWith("/");

        if (!isValid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Invalid Secret Path. Must start with '/'",
            path: [index, "rhs"]
          });
        }
      }

      if (lhs === "action") {
        const assignableSubjectsCondition = conditions.find((c) => c.lhs === "subject");

        let subjectConfig: SubjectValidationConfig | null = null;
        if (assignableSubjectsCondition != null) {
          const subjectOperator = assignableSubjectsCondition.operator;
          const subjectValues = assignableSubjectsCondition.rhs
            .split(",")
            .map((v) => v.trim())
            .filter(Boolean);
          if (subjectOperator === PermissionConditionOperators.$IN) {
            subjectConfig = { allowedSubjects: new Set(subjectValues) };
          } else if (subjectOperator === PermissionConditionOperators.$EQ) {
            const trimmed = assignableSubjectsCondition.rhs.trim();
            if (trimmed) {
              subjectConfig = { allowedSubjects: new Set([trimmed]) };
            }
          } else if (subjectOperator === PermissionConditionOperators.$NEQ) {
            const trimmed = assignableSubjectsCondition.rhs.trim();
            if (trimmed) {
              subjectConfig = { forbiddenSubjects: new Set([trimmed]) };
            }
          } else if (subjectOperator === PermissionConditionOperators.$GLOB) {
            const trimmed = assignableSubjectsCondition.rhs.trim();
            if (trimmed) {
              subjectConfig = { globPattern: trimmed };
            }
          }
        }

        const valuesToValidate =
          operator === PermissionConditionOperators.$IN
            ? rhs
                .split(",")
                .map((v) => v.trim())
                .filter(Boolean)
            : [rhs.trim()];

        const error = valuesToValidate
          .map((v) => validateAssignableActionFormat(v, subjectConfig))
          .find((e) => e !== null);
        if (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: error,
            path: [index, "rhs"]
          });
        }
      }

      if (operator === PermissionConditionOperators.$EQ && rhs.includes(",")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            '"Equal" checks cannot contain comma separated values. Use "IN" operator instead.',
          path: [index, "rhs"]
        });
      }

      if (operator === PermissionConditionOperators.$NEQ && rhs.includes(",")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            '"Not Equal" checks cannot contain comma separated values. Use "IN" operator with "Forbid" instead.',
          path: [index, "rhs"]
        });
      }
    });
  });

// Unified mapping of permission subjects to their actions and allowed condition keys
// Actions without restrictions (undefined or not in map) allow all conditions
export type ActionAllowedConditionsType = Partial<
  Record<ProjectPermissionSub, Partial<Record<string, string[]>>>
>;

export const ACTION_ALLOWED_CONDITIONS: ActionAllowedConditionsType = {
  [ProjectPermissionSub.Member]: {
    [ProjectPermissionMemberActions.Read]: [],
    [ProjectPermissionMemberActions.Create]: [],
    [ProjectPermissionMemberActions.Edit]: [],
    [ProjectPermissionMemberActions.Delete]: [],
    [ProjectPermissionMemberActions.AssumePrivileges]: ["userEmail"],
    [ProjectPermissionMemberActions.GrantPrivileges]: [
      "userEmail",
      "assignableRole",
      "assignableSubject",
      "assignableAction"
    ],
    [ProjectPermissionMemberActions.AssignRole]: ["userEmail", "assignableRole"],
    [ProjectPermissionMemberActions.AssignAdditionalPrivileges]: [
      "userEmail",
      "assignableSubject",
      "assignableAction"
    ]
  },
  [ProjectPermissionSub.Identity]: {
    [ProjectPermissionIdentityActions.Read]: ["identityId"],
    [ProjectPermissionIdentityActions.Create]: [],
    [ProjectPermissionIdentityActions.Edit]: ["identityId"],
    [ProjectPermissionIdentityActions.Delete]: ["identityId"],
    [ProjectPermissionIdentityActions.GrantPrivileges]: [
      "identityId",
      "assignableRole",
      "assignableSubject",
      "assignableAction"
    ],
    [ProjectPermissionIdentityActions.AssignRole]: ["identityId", "assignableRole"],
    [ProjectPermissionIdentityActions.AssignAdditionalPrivileges]: [
      "identityId",
      "assignableSubject",
      "assignableAction"
    ],
    [ProjectPermissionIdentityActions.AssumePrivileges]: ["identityId"],
    [ProjectPermissionIdentityActions.RevokeAuth]: ["identityId"],
    [ProjectPermissionIdentityActions.EditAuth]: ["identityId"],
    [ProjectPermissionIdentityActions.CreateToken]: ["identityId"],
    [ProjectPermissionIdentityActions.GetToken]: ["identityId"],
    [ProjectPermissionIdentityActions.DeleteToken]: ["identityId"]
  },
  [ProjectPermissionSub.Groups]: {
    [ProjectPermissionGroupActions.Read]: [],
    [ProjectPermissionGroupActions.Create]: [],
    [ProjectPermissionGroupActions.Edit]: [],
    [ProjectPermissionGroupActions.Delete]: [],
    [ProjectPermissionGroupActions.GrantPrivileges]: ["groupName", "assignableRole"],
    [ProjectPermissionGroupActions.AssignRole]: ["groupName", "assignableRole"]
  }
};

// Utility function to get action labels from PROJECT_PERMISSION_OBJECT
// This is called lazily at validation time, not at module load time
export const getActionLabelsForSubject = (
  subject: ProjectPermissionSub
): Record<string, string> => {
  /* eslint-disable @typescript-eslint/no-use-before-define */
  const subjectConfig =
    PROJECT_PERMISSION_OBJECT[subject as keyof typeof PROJECT_PERMISSION_OBJECT];
  /* eslint-enable @typescript-eslint/no-use-before-define */
  if (!subjectConfig?.actions) return {};

  return subjectConfig.actions.reduce(
    (acc, action) => {
      acc[action.value as string] = action.label;
      return acc;
    },
    {} as Record<string, string>
  );
};

// Factory function to create policy schemas with condition validation for any subject
function createPolicySchemaWithConditions<TSchema extends z.AnyZodObject>(
  baseSchema: TSchema,
  subject: ProjectPermissionSub,
  actionsEnum: Record<string, string>
) {
  const subjectConditions = ACTION_ALLOWED_CONDITIONS[subject];

  return baseSchema
    .extend({
      inverted: z.boolean().optional(),
      conditions: ConditionSchema
    })
    .superRefine((data, ctx) => {
      if (!subjectConditions) return;
      const conditions = data.conditions as Array<{ lhs: string }> | undefined;
      if (!conditions || conditions.length === 0) return;

      const selectedActions = Object.entries(data)
        .filter(([key, value]) => value === true && Object.values(actionsEnum).includes(key))
        .map(([key]) => key);

      if (selectedActions.length === 0) return;

      const actionLabels = getActionLabelsForSubject(subject);

      conditions.forEach((condition, index) => {
        const conditionKey = condition.lhs;

        const disallowingActions = selectedActions.filter((action) => {
          const allowedConditions = subjectConditions[action];
          if (!allowedConditions) return false;
          return !allowedConditions.includes(conditionKey);
        });

        if (disallowingActions.length > 0) {
          const actionNames = disallowingActions
            .map((action) => actionLabels[action] || action)
            .join(", ");
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `This condition is not available for the actions: ${actionNames}.`,
            path: ["conditions", index, "lhs"]
          });
        }
      });
    });
}

// Create schema with condition validation for Secrets
const SecretPolicyActionWithConditionsSchema = createPolicySchemaWithConditions(
  SecretPolicyActionSchema,
  ProjectPermissionSub.Secrets,
  ProjectPermissionSecretActions
);

// Create schema with condition validation for Member
const MemberPolicyActionSchema = createPolicySchemaWithConditions(
  z.object({
    [ProjectPermissionMemberActions.Read]: z.boolean().optional(),
    [ProjectPermissionMemberActions.Create]: z.boolean().optional(),
    [ProjectPermissionMemberActions.Edit]: z.boolean().optional(),
    [ProjectPermissionMemberActions.Delete]: z.boolean().optional(),
    [ProjectPermissionMemberActions.GrantPrivileges]: z.boolean().optional(),
    [ProjectPermissionMemberActions.AssignRole]: z.boolean().optional(),
    [ProjectPermissionMemberActions.AssignAdditionalPrivileges]: z.boolean().optional(),
    [ProjectPermissionMemberActions.AssumePrivileges]: z.boolean().optional()
  }),
  ProjectPermissionSub.Member,
  ProjectPermissionMemberActions
);

// Create schema with condition validation for Identity
const IdentityPolicyActionSchema = createPolicySchemaWithConditions(
  z.object({
    [ProjectPermissionIdentityActions.Read]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.Create]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.Edit]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.Delete]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.GrantPrivileges]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.AssignRole]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.AssignAdditionalPrivileges]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.AssumePrivileges]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.RevokeAuth]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.EditAuth]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.GetToken]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.CreateToken]: z.boolean().optional(),
    [ProjectPermissionIdentityActions.DeleteToken]: z.boolean().optional()
  }),
  ProjectPermissionSub.Identity,
  ProjectPermissionIdentityActions
);

// Create schema with condition validation for Groups
const GroupPolicyActionSchemaWithConditions = createPolicySchemaWithConditions(
  z.object({
    [ProjectPermissionGroupActions.Read]: z.boolean().optional(),
    [ProjectPermissionGroupActions.Create]: z.boolean().optional(),
    [ProjectPermissionGroupActions.Edit]: z.boolean().optional(),
    [ProjectPermissionGroupActions.Delete]: z.boolean().optional(),
    [ProjectPermissionGroupActions.GrantPrivileges]: z.boolean().optional(),
    [ProjectPermissionGroupActions.AssignRole]: z.boolean().optional()
  }),
  ProjectPermissionSub.Groups,
  ProjectPermissionGroupActions
);

export const projectRoleFormSchema = z.object({
  name: z.string().trim(),
  description: z.string().trim().nullish(),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .refine((val) => val !== "custom", { message: "Cannot use custom as its a keyword" }),
  permissions: z
    .object({
      [ProjectPermissionSub.Secrets]: SecretPolicyActionWithConditionsSchema.array().default([]),
      [ProjectPermissionSub.SecretFolders]: SecretFolderPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.SecretImports]: GeneralPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.DynamicSecrets]: DynamicSecretPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.Identity]: IdentityPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.SecretSyncs]: SecretSyncPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.AppConnections]: AppConnectionPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.HsmConnectors]: HsmConnectorPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.PkiSyncs]: PkiSyncPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),

      [ProjectPermissionSub.Commits]: CommitPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.Member]: MemberPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.Groups]: GroupPolicyActionSchemaWithConditions.array().default([]),
      [ProjectPermissionSub.Role]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.Integrations]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.Webhooks]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.ServiceTokens]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.HoneyTokens]: HoneyTokenPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.ProxiedServices]: ProxiedServicePolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.Settings]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.SecretValidationRules]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.Environments]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.AuditLogs]: AuditLogsPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.Insights]: InsightsPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.IpAllowList]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.CertificateAuthorities]: CertificateAuthorityPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.Certificates]: CertificatePolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.PkiSubscribers]: PkiSubscriberPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.PkiAlerts]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.PkiCollections]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.CertificateInventoryViews]: GeneralPolicyActionSchema.array().default(
        []
      ),
      [ProjectPermissionSub.Application]: z
        .object({
          read: z.boolean().optional(),
          list: z.boolean().optional(),
          create: z.boolean().optional()
        })
        .array()
        .default([]),
      [ProjectPermissionSub.PkiDiscovery]: z
        .object({
          read: z.boolean().optional(),
          create: z.boolean().optional(),
          edit: z.boolean().optional(),
          delete: z.boolean().optional(),
          "run-scan": z.boolean().optional()
        })
        .array()
        .default([]),
      [ProjectPermissionSub.PkiCertificateInstallations]: z
        .object({
          read: z.boolean().optional(),
          edit: z.boolean().optional(),
          delete: z.boolean().optional()
        })
        .array()
        .default([]),
      [ProjectPermissionSub.CodeSigners]: z
        .object({
          read: z.boolean().optional(),
          create: z.boolean().optional(),
          edit: z.boolean().optional(),
          delete: z.boolean().optional(),
          sign: z.boolean().optional()
        })
        .array()
        .default([]),
      [ProjectPermissionSub.CertificateTemplates]: PkiTemplatePolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.CertificateProfiles]: CertificateProfilePolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.CertificatePolicies]: CertificatePolicyPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.SecretApproval]: ApprovalPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.SecretRollback]: SecretRollbackPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.Project]: WorkspacePolicyActionSchema.array().default([]),
      [ProjectPermissionSub.Tags]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.SecretRotation]: SecretRotationPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.Kms]: GeneralPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.Cmek]: CmekPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.Kmip]: KmipPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.SecretScanningDataSources]:
        SecretScanningDataSourcePolicyActionSchema.array().default([]),
      [ProjectPermissionSub.SecretScanningFindings]:
        SecretScanningFindingPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.SecretScanningConfigs]:
        SecretScanningConfigPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.SecretEventSubscriptions]: SecretEventsPolicyActionSchema.extend({
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.ApprovalRequests]: ApprovalRequestPolicyActionSchema.array().default(
        []
      ),
      [ProjectPermissionSub.ApprovalRequestGrants]:
        ApprovalRequestGrantPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.AgentVaultAccessBundles]:
        AgentVaultAccessBundlePolicyActionSchema.array().default([]),
      [ProjectPermissionSub.AgentVaultSessions]:
        AgentVaultSessionPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.AgentVaultProxies]: AgentVaultProxyPolicyActionSchema.array().default(
        []
      ),
      [ProjectPermissionSub.AgentVaultSkills]: AgentVaultSkillPolicyActionSchema.array().default(
        []
      ),
      [ProjectPermissionSub.AgentVaultVariables]:
        AgentVaultVariablePolicyActionSchema.array().default([]),
      [ProjectPermissionSub.AgentVaultHooks]: AgentVaultHookPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.IacRuns]: IacRunsPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.IacVariables]: IacVariablesPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.IacState]: IacStatePolicyActionSchema.array().default([]),
      [ProjectPermissionSub.IacSettings]: IacSettingsPolicyActionSchema.array().default([]),
      [ProjectPermissionSub.ProjectFolderGrant]: ProjectFolderGrantPolicyActionSchema.extend({
        inverted: z.boolean().optional(),
        conditions: ConditionSchema
      })
        .array()
        .default([]),
      [ProjectPermissionSub.SecretApprovalRequest]:
        SecretApprovalRequestPolicyActionSchema.array().default([])
    })
    .partial()
    .optional()
    .superRefine((permissions, ctx) => {
      if (!permissions) return;

      const NON_ACTION_KEYS = new Set(["conditions", "inverted"]);

      Object.entries(permissions).forEach(([subject, rules]) => {
        if (!Array.isArray(rules)) return;
        rules.forEach((rule, ruleIndex) => {
          if (!rule || typeof rule !== "object") return;
          const hasAction = Object.entries(rule).some(
            ([key, value]) => !NON_ACTION_KEYS.has(key) && value === true
          );
          if (!hasAction) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "At least one action is required",
              path: [subject, ruleIndex, "actionRequired"]
            });
          }
        });
      });
    })
});

export type TFormSchema = z.infer<typeof projectRoleFormSchema>;

type TConditionalFields =
  | ProjectPermissionSub.Secrets
  | ProjectPermissionSub.SecretFolders
  | ProjectPermissionSub.SecretImports
  | ProjectPermissionSub.DynamicSecrets
  | ProjectPermissionSub.PkiSubscribers
  | ProjectPermissionSub.CertificateTemplates
  | ProjectPermissionSub.CertificateAuthorities
  | ProjectPermissionSub.Certificates
  | ProjectPermissionSub.CertificateProfiles
  | ProjectPermissionSub.CertificatePolicies
  | ProjectPermissionSub.SecretRotation
  | ProjectPermissionSub.Identity
  | ProjectPermissionSub.SecretSyncs
  | ProjectPermissionSub.PkiSyncs
  | ProjectPermissionSub.SecretEventSubscriptions
  | ProjectPermissionSub.AppConnections
  | ProjectPermissionSub.Member
  | ProjectPermissionSub.Groups
  | ProjectPermissionSub.Commits
  | ProjectPermissionSub.HoneyTokens
  | ProjectPermissionSub.ProxiedServices
  | ProjectPermissionSub.ProjectFolderGrant;

export const isConditionalSubjects = (
  subject: ProjectPermissionSub
): subject is TConditionalFields =>
  subject === (ProjectPermissionSub.Secrets as const) ||
  subject === ProjectPermissionSub.DynamicSecrets ||
  subject === ProjectPermissionSub.SecretImports ||
  subject === ProjectPermissionSub.SecretFolders ||
  subject === ProjectPermissionSub.Identity ||
  subject === ProjectPermissionSub.SecretRotation ||
  subject === ProjectPermissionSub.PkiSubscribers ||
  subject === ProjectPermissionSub.CertificateTemplates ||
  subject === ProjectPermissionSub.CertificateAuthorities ||
  subject === ProjectPermissionSub.Certificates ||
  subject === ProjectPermissionSub.CertificateProfiles ||
  subject === ProjectPermissionSub.CertificatePolicies ||
  subject === ProjectPermissionSub.SecretSyncs ||
  subject === ProjectPermissionSub.PkiSyncs ||
  subject === ProjectPermissionSub.SecretEventSubscriptions ||
  subject === ProjectPermissionSub.AppConnections ||
  subject === ProjectPermissionSub.Member ||
  subject === ProjectPermissionSub.Groups ||
  subject === ProjectPermissionSub.Commits ||
  subject === ProjectPermissionSub.HoneyTokens ||
  subject === ProjectPermissionSub.ProxiedServices ||
  subject === ProjectPermissionSub.ProjectFolderGrant;

const CONDITION_DISPLAY_ORDER = [
  "userEmail",
  "identityId",
  "groupName",
  "assignableRole",
  "assignableSubject",
  "assignableAction",
  "environment",
  "secretPath",
  "secretName",
  "secretTags",
  "metadataKey",
  "metadataValue"
];

const sortConditionsByDisplayOrder = (
  conditions: z.infer<typeof ConditionSchema>
): z.infer<typeof ConditionSchema> => {
  return [...conditions].sort((a, b) => {
    const indexA = CONDITION_DISPLAY_ORDER.indexOf(a.lhs);
    const indexB = CONDITION_DISPLAY_ORDER.indexOf(b.lhs);
    const orderA = indexA === -1 ? CONDITION_DISPLAY_ORDER.length : indexA;
    const orderB = indexB === -1 ? CONDITION_DISPLAY_ORDER.length : indexB;
    return orderA - orderB;
  });
};

export const convertCaslConditionToFormOperator = (caslConditions: TPermissionCondition) => {
  const formConditions: z.infer<typeof ConditionSchema> = [];
  Object.entries(caslConditions).forEach(([type, condition]) => {
    if (typeof condition === "string") {
      formConditions.push({
        operator: PermissionConditionOperators.$EQ,
        lhs: type,
        rhs: condition
      });
    } else {
      Object.keys(condition).forEach((conditionOperator) => {
        const rhs = condition[conditionOperator as PermissionConditionOperators];
        if (Array.isArray(rhs) || typeof rhs === "string") {
          formConditions.push({
            operator: conditionOperator,
            lhs: type,
            rhs: typeof rhs === "string" ? rhs : rhs.join(",")
          });
        } else if (
          conditionOperator === PermissionConditionOperators.$ELEMENTMATCH &&
          type === "metadata"
        ) {
          const deepKeyCondition = rhs.key;
          if (deepKeyCondition) {
            if (typeof deepKeyCondition === "string") {
              formConditions.push({
                operator: PermissionConditionOperators.$EQ,
                lhs: "metadataKey",
                rhs: deepKeyCondition
              });
            } else {
              Object.keys(deepKeyCondition).forEach((keyOperator) => {
                const deepRhs = deepKeyCondition?.[keyOperator as PermissionConditionOperators];
                if (deepRhs && (Array.isArray(deepRhs) || typeof deepRhs === "string")) {
                  formConditions.push({
                    operator: keyOperator,
                    lhs: "metadataKey",
                    rhs: typeof deepRhs === "string" ? deepRhs : deepRhs.join(",")
                  });
                }
              });
            }
          }
          const deepValueCondition = rhs.value;
          if (deepValueCondition) {
            if (typeof deepValueCondition === "string") {
              formConditions.push({
                operator: PermissionConditionOperators.$EQ,
                lhs: "metadataValue",
                rhs: deepValueCondition
              });
            } else {
              Object.keys(deepValueCondition).forEach((keyOperator) => {
                const deepRhs = deepValueCondition?.[keyOperator as PermissionConditionOperators];
                if (deepRhs && (Array.isArray(deepRhs) || typeof deepRhs === "string")) {
                  formConditions.push({
                    operator: keyOperator,
                    lhs: "metadataValue",
                    rhs: typeof deepRhs === "string" ? deepRhs : deepRhs.join(",")
                  });
                }
              });
            }
          }
        }
      });
    }
  });
  return sortConditionsByDisplayOrder(formConditions);
};

// convert role permission to form compatible data structure
// Subjects whose rules carry no conditions, so each action maps straight onto a checkbox.
const AGENT_VAULT_FORM_SUBJECTS = new Set<ProjectPermissionSub>([
  ProjectPermissionSub.AgentVaultAccessBundles,
  ProjectPermissionSub.AgentVaultHooks,
  ProjectPermissionSub.AgentVaultSessions,
  ProjectPermissionSub.AgentVaultProxies,
  ProjectPermissionSub.AgentVaultSkills,
  ProjectPermissionSub.AgentVaultVariables,
  ProjectPermissionSub.IacRuns,
  ProjectPermissionSub.IacVariables,
  ProjectPermissionSub.IacState,
  ProjectPermissionSub.IacSettings
]);

export const rolePermission2Form = (permissions: TProjectPermission[] = []) => {
  const formVal: Partial<TFormSchema["permissions"]> = {};

  permissions.forEach((permission) => {
    const { subject: caslSub, action, conditions, inverted } = permission;
    const subject = (typeof caslSub === "string" ? caslSub : caslSub[0]) as ProjectPermissionSub;
    if (!action.length) return;

    if (
      [
        ProjectPermissionSub.Secrets,
        ProjectPermissionSub.DynamicSecrets,
        ProjectPermissionSub.SecretFolders,
        ProjectPermissionSub.SecretImports,
        ProjectPermissionSub.Role,
        ProjectPermissionSub.Integrations,
        ProjectPermissionSub.Webhooks,
        ProjectPermissionSub.ServiceTokens,
        ProjectPermissionSub.HoneyTokens,
        ProjectPermissionSub.ProxiedServices,
        ProjectPermissionSub.Settings,
        ProjectPermissionSub.Environments,
        ProjectPermissionSub.AuditLogs,
        ProjectPermissionSub.IpAllowList,
        ProjectPermissionSub.CertificateAuthorities,
        ProjectPermissionSub.PkiAlerts,
        ProjectPermissionSub.Identity,
        ProjectPermissionSub.Member,
        ProjectPermissionSub.Groups,
        ProjectPermissionSub.PkiCollections,
        ProjectPermissionSub.CertificateInventoryViews,
        ProjectPermissionSub.Tags,
        ProjectPermissionSub.SecretRotation,
        ProjectPermissionSub.Kms,
        ProjectPermissionSub.SecretSyncs,
        ProjectPermissionSub.SecretValidationRules,
        ProjectPermissionSub.PkiSyncs,
        ProjectPermissionSub.SecretEventSubscriptions,
        ProjectPermissionSub.AppConnections,
        ProjectPermissionSub.HsmConnectors,
        ProjectPermissionSub.Insights,
        ProjectPermissionSub.ProjectFolderGrant
      ].includes(subject)
    ) {
      // from above statement we are sure it won't be undefined
      if (isConditionalSubjects(subject)) {
        if (!formVal[subject]) formVal[subject] = [];

        if (subject === ProjectPermissionSub.SecretRotation) {
          const canRead = action.includes(ProjectPermissionSecretRotationActions.Read);
          const canReadCredentials = action.includes(
            ProjectPermissionSecretRotationActions.ReadGeneratedCredentials
          );
          const canEdit = action.includes(ProjectPermissionSecretRotationActions.Edit);
          const canDelete = action.includes(ProjectPermissionSecretRotationActions.Delete);
          const canCreate = action.includes(ProjectPermissionSecretRotationActions.Create);
          const canRotate = action.includes(ProjectPermissionSecretRotationActions.RotateSecrets);

          // from above statement we are sure it won't be undefined
          formVal[subject]!.push({
            [ProjectPermissionSecretRotationActions.Read]: canRead,
            [ProjectPermissionSecretRotationActions.ReadGeneratedCredentials]: canReadCredentials,
            [ProjectPermissionSecretRotationActions.Create]: canCreate,
            [ProjectPermissionSecretRotationActions.Edit]: canEdit,
            [ProjectPermissionSecretRotationActions.Delete]: canDelete,
            [ProjectPermissionSecretRotationActions.RotateSecrets]: canRotate,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });
          return;
        }

        if (subject === ProjectPermissionSub.SecretSyncs) {
          const canRead = action.includes(ProjectPermissionSecretSyncActions.Read);
          const canEdit = action.includes(ProjectPermissionSecretSyncActions.Edit);
          const canDelete = action.includes(ProjectPermissionSecretSyncActions.Delete);
          const canCreate = action.includes(ProjectPermissionSecretSyncActions.Create);
          const canSyncSecrets = action.includes(ProjectPermissionSecretSyncActions.SyncSecrets);
          const canImportSecrets = action.includes(
            ProjectPermissionSecretSyncActions.ImportSecrets
          );
          const canRemoveSecrets = action.includes(
            ProjectPermissionSecretSyncActions.RemoveSecrets
          );

          if (!formVal[subject]) formVal[subject] = [{ conditions: [], inverted: false }];

          // from above statement we are sure it won't be undefined
          formVal[subject]!.push({
            [ProjectPermissionSecretSyncActions.Read]: canRead,
            [ProjectPermissionSecretSyncActions.Create]: canCreate,
            [ProjectPermissionSecretSyncActions.Edit]: canEdit,
            [ProjectPermissionSecretSyncActions.Delete]: canDelete,
            [ProjectPermissionSecretSyncActions.SyncSecrets]: canSyncSecrets,
            [ProjectPermissionSecretSyncActions.ImportSecrets]: canImportSecrets,
            [ProjectPermissionSecretSyncActions.RemoveSecrets]: canRemoveSecrets,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });
          return;
        }

        if (subject === ProjectPermissionSub.PkiSyncs) {
          const canRead = action.includes(ProjectPermissionPkiSyncActions.Read);
          const canEdit = action.includes(ProjectPermissionPkiSyncActions.Edit);
          const canDelete = action.includes(ProjectPermissionPkiSyncActions.Delete);
          const canCreate = action.includes(ProjectPermissionPkiSyncActions.Create);
          const canSyncCertificates = action.includes(
            ProjectPermissionPkiSyncActions.SyncCertificates
          );
          const canImportCertificates = action.includes(
            ProjectPermissionPkiSyncActions.ImportCertificates
          );
          const canRemoveCertificates = action.includes(
            ProjectPermissionPkiSyncActions.RemoveCertificates
          );
          const canSetPostSyncCommand = action.includes(
            ProjectPermissionPkiSyncActions.SetPostSyncCommand
          );
          const canSetHealthCheckCommand = action.includes(
            ProjectPermissionPkiSyncActions.SetHealthCheckCommand
          );
          const canSetTargetHost = action.includes(ProjectPermissionPkiSyncActions.SetTargetHost);

          if (!formVal[subject]) formVal[subject] = [{ conditions: [], inverted: false }];

          // from above statement we are sure it won't be undefined
          formVal[subject]!.push({
            [ProjectPermissionPkiSyncActions.Read]: canRead,
            [ProjectPermissionPkiSyncActions.Create]: canCreate,
            [ProjectPermissionPkiSyncActions.Edit]: canEdit,
            [ProjectPermissionPkiSyncActions.Delete]: canDelete,
            [ProjectPermissionPkiSyncActions.SyncCertificates]: canSyncCertificates,
            [ProjectPermissionPkiSyncActions.ImportCertificates]: canImportCertificates,
            [ProjectPermissionPkiSyncActions.RemoveCertificates]: canRemoveCertificates,
            [ProjectPermissionPkiSyncActions.SetPostSyncCommand]: canSetPostSyncCommand,
            [ProjectPermissionPkiSyncActions.SetHealthCheckCommand]: canSetHealthCheckCommand,
            [ProjectPermissionPkiSyncActions.SetTargetHost]: canSetTargetHost,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });
          return;
        }

        if (subject === ProjectPermissionSub.DynamicSecrets) {
          const canRead = action.includes(ProjectPermissionDynamicSecretActions.ReadRootCredential);
          const canEdit = action.includes(ProjectPermissionDynamicSecretActions.EditRootCredential);
          const canDelete = action.includes(
            ProjectPermissionDynamicSecretActions.DeleteRootCredential
          );
          const canCreate = action.includes(
            ProjectPermissionDynamicSecretActions.CreateRootCredential
          );
          const canLease = action.includes(ProjectPermissionDynamicSecretActions.Lease);

          // from above statement we are sure it won't be undefined
          formVal[subject]!.push({
            [ProjectPermissionDynamicSecretActions.ReadRootCredential]: canRead,
            [ProjectPermissionDynamicSecretActions.CreateRootCredential]: canCreate,
            [ProjectPermissionDynamicSecretActions.EditRootCredential]: canEdit,
            [ProjectPermissionDynamicSecretActions.DeleteRootCredential]: canDelete,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted,
            [ProjectPermissionDynamicSecretActions.Lease]: canLease
          });
          return;
        }

        if (subject === ProjectPermissionSub.Secrets) {
          const canDescribeAndReadValue = action.includes(
            ProjectPermissionSecretActions.DescribeAndReadValue
          );
          const canDescribe = action.includes(ProjectPermissionSecretActions.DescribeSecret);
          const canReadValue = action.includes(ProjectPermissionSecretActions.ReadValue);

          const canEdit = action.includes(ProjectPermissionSecretActions.Edit);
          const canDelete = action.includes(ProjectPermissionSecretActions.Delete);
          const canCreate = action.includes(ProjectPermissionSecretActions.Create);
          const canSubscribe = action.includes(ProjectPermissionSecretActions.Subscribe);

          // from above statement we are sure it won't be undefined
          formVal[subject]!.push({
            describeSecret: canDescribe,
            read: canDescribeAndReadValue,
            readValue: canReadValue,
            create: canCreate,
            edit: canEdit,
            delete: canDelete,
            subscribe: canSubscribe,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });

          return;
        }

        if (subject === ProjectPermissionSub.SecretEventSubscriptions) {
          const canSubscribeCreate = action.includes(
            ProjectPermissionSecretEventActions.SubscribeToCreationEvents
          );
          const canSubscribeUpdate = action.includes(
            ProjectPermissionSecretEventActions.SubscribeToUpdateEvents
          );
          const canSubscribeDelete = action.includes(
            ProjectPermissionSecretEventActions.SubscribeToDeletionEvents
          );
          const canSubscribeImportMutations = action.includes(
            ProjectPermissionSecretEventActions.SubscribeToImportMutationEvents
          );

          // from above statement we are sure it won't be undefined
          formVal[subject]!.push({
            "subscribe-to-creation-events": canSubscribeCreate,
            "subscribe-to-deletion-events": canSubscribeDelete,
            "subscribe-to-update-events": canSubscribeUpdate,
            "subscribe-to-import-mutation-events": canSubscribeImportMutations,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : []
          });

          return;
        }

        if (subject === ProjectPermissionSub.AppConnections) {
          const canCreate = action.includes(ProjectPermissionAppConnectionActions.Create);
          const canRead = action.includes(ProjectPermissionAppConnectionActions.Read);
          const canEdit = action.includes(ProjectPermissionAppConnectionActions.Edit);
          const canDelete = action.includes(ProjectPermissionAppConnectionActions.Delete);
          const canConnect = action.includes(ProjectPermissionAppConnectionActions.Connect);
          const canRotateCredentials = action.includes(
            ProjectPermissionAppConnectionActions.RotateCredentials
          );

          // from above statement we are sure it won't be undefined
          formVal[subject]!.push({
            [ProjectPermissionAppConnectionActions.Read]: canRead,
            [ProjectPermissionAppConnectionActions.Create]: canCreate,
            [ProjectPermissionAppConnectionActions.Edit]: canEdit,
            [ProjectPermissionAppConnectionActions.Delete]: canDelete,
            [ProjectPermissionAppConnectionActions.Connect]: canConnect,
            [ProjectPermissionAppConnectionActions.RotateCredentials]: canRotateCredentials,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });

          return;
        }

        if (subject === ProjectPermissionSub.Identity) {
          const canRead = action.includes(ProjectPermissionIdentityActions.Read);
          const canCreate = action.includes(ProjectPermissionIdentityActions.Create);
          const canEdit = action.includes(ProjectPermissionIdentityActions.Edit);
          const canDelete = action.includes(ProjectPermissionIdentityActions.Delete);
          const canGrantPrivileges = action.includes(
            ProjectPermissionIdentityActions.GrantPrivileges
          );
          const canAssignRole = action.includes(ProjectPermissionIdentityActions.AssignRole);
          const canAssignAdditionalPrivileges = action.includes(
            ProjectPermissionIdentityActions.AssignAdditionalPrivileges
          );
          const canAssumePrivileges = action.includes(
            ProjectPermissionIdentityActions.AssumePrivileges
          );
          const canRevokeAuth = action.includes(ProjectPermissionIdentityActions.RevokeAuth);
          const canEditAuth = action.includes(ProjectPermissionIdentityActions.EditAuth);
          const canCreateToken = action.includes(ProjectPermissionIdentityActions.CreateToken);
          const canGetToken = action.includes(ProjectPermissionIdentityActions.GetToken);
          const canDeleteToken = action.includes(ProjectPermissionIdentityActions.DeleteToken);

          // from above statement we are sure it won't be undefined
          formVal[subject]!.push({
            [ProjectPermissionIdentityActions.Read]: canRead,
            [ProjectPermissionIdentityActions.Create]: canCreate,
            [ProjectPermissionIdentityActions.Edit]: canEdit,
            [ProjectPermissionIdentityActions.Delete]: canDelete,
            [ProjectPermissionIdentityActions.GrantPrivileges]: canGrantPrivileges,
            [ProjectPermissionIdentityActions.AssignRole]: canAssignRole,
            [ProjectPermissionIdentityActions.AssignAdditionalPrivileges]:
              canAssignAdditionalPrivileges,
            [ProjectPermissionIdentityActions.AssumePrivileges]: canAssumePrivileges,
            [ProjectPermissionIdentityActions.RevokeAuth]: canRevokeAuth,
            [ProjectPermissionIdentityActions.EditAuth]: canEditAuth,
            [ProjectPermissionIdentityActions.CreateToken]: canCreateToken,
            [ProjectPermissionIdentityActions.GetToken]: canGetToken,
            [ProjectPermissionIdentityActions.DeleteToken]: canDeleteToken,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });

          return;
        }

        if (subject === ProjectPermissionSub.CertificateAuthorities) {
          const canRead = action.includes(ProjectPermissionCertificateAuthorityActions.Read);
          const canCreate = action.includes(ProjectPermissionCertificateAuthorityActions.Create);
          const canEdit = action.includes(ProjectPermissionCertificateAuthorityActions.Edit);
          const canDelete = action.includes(ProjectPermissionCertificateAuthorityActions.Delete);
          const canIssue = action.includes(
            ProjectPermissionCertificateAuthorityActions.IssueCACertificate
          );
          const canSignIntermediate = action.includes(
            ProjectPermissionCertificateAuthorityActions.SignIntermediate
          );

          // from above statement we are sure it won't be undefined
          formVal[subject]!.push({
            [ProjectPermissionCertificateAuthorityActions.Read]: canRead,
            [ProjectPermissionCertificateAuthorityActions.Create]: canCreate,
            [ProjectPermissionCertificateAuthorityActions.Edit]: canEdit,
            [ProjectPermissionCertificateAuthorityActions.Delete]: canDelete,
            [ProjectPermissionCertificateAuthorityActions.IssueCACertificate]: canIssue,
            [ProjectPermissionCertificateAuthorityActions.SignIntermediate]: canSignIntermediate,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });

          return;
        }

        if (subject === ProjectPermissionSub.Member) {
          const canRead = action.includes(ProjectPermissionMemberActions.Read);
          const canCreate = action.includes(ProjectPermissionMemberActions.Create);
          const canEdit = action.includes(ProjectPermissionMemberActions.Edit);
          const canDelete = action.includes(ProjectPermissionMemberActions.Delete);
          const canGrantPrivileges = action.includes(
            ProjectPermissionMemberActions.GrantPrivileges
          );
          const canAssignRole = action.includes(ProjectPermissionMemberActions.AssignRole);
          const canAssignAdditionalPrivileges = action.includes(
            ProjectPermissionMemberActions.AssignAdditionalPrivileges
          );
          const canAssumePrivileges = action.includes(
            ProjectPermissionMemberActions.AssumePrivileges
          );

          formVal[subject]!.push({
            [ProjectPermissionMemberActions.Read]: canRead,
            [ProjectPermissionMemberActions.Create]: canCreate,
            [ProjectPermissionMemberActions.Edit]: canEdit,
            [ProjectPermissionMemberActions.Delete]: canDelete,
            [ProjectPermissionMemberActions.GrantPrivileges]: canGrantPrivileges,
            [ProjectPermissionMemberActions.AssignRole]: canAssignRole,
            [ProjectPermissionMemberActions.AssignAdditionalPrivileges]:
              canAssignAdditionalPrivileges,
            [ProjectPermissionMemberActions.AssumePrivileges]: canAssumePrivileges,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });

          return;
        }

        if (subject === ProjectPermissionSub.Groups) {
          const canRead = action.includes(ProjectPermissionGroupActions.Read);
          const canCreate = action.includes(ProjectPermissionGroupActions.Create);
          const canEdit = action.includes(ProjectPermissionGroupActions.Edit);
          const canDelete = action.includes(ProjectPermissionGroupActions.Delete);
          const canGrantPrivileges = action.includes(ProjectPermissionGroupActions.GrantPrivileges);
          const canAssignRole = action.includes(ProjectPermissionGroupActions.AssignRole);

          formVal[subject]!.push({
            [ProjectPermissionGroupActions.Read]: canRead,
            [ProjectPermissionGroupActions.Create]: canCreate,
            [ProjectPermissionGroupActions.Edit]: canEdit,
            [ProjectPermissionGroupActions.Delete]: canDelete,
            [ProjectPermissionGroupActions.GrantPrivileges]: canGrantPrivileges,
            [ProjectPermissionGroupActions.AssignRole]: canAssignRole,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });

          return;
        }

        if (subject === ProjectPermissionSub.HoneyTokens) {
          formVal[subject]!.push({
            [ProjectPermissionHoneyTokenActions.Read]: action.includes(
              ProjectPermissionHoneyTokenActions.Read
            ),
            [ProjectPermissionHoneyTokenActions.ReadCredentials]: action.includes(
              ProjectPermissionHoneyTokenActions.ReadCredentials
            ),
            [ProjectPermissionHoneyTokenActions.Create]: action.includes(
              ProjectPermissionHoneyTokenActions.Create
            ),
            [ProjectPermissionHoneyTokenActions.Edit]: action.includes(
              ProjectPermissionHoneyTokenActions.Edit
            ),
            [ProjectPermissionHoneyTokenActions.Reset]: action.includes(
              ProjectPermissionHoneyTokenActions.Reset
            ),
            [ProjectPermissionHoneyTokenActions.Revoke]: action.includes(
              ProjectPermissionHoneyTokenActions.Revoke
            ),
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });
          return;
        }

        if (subject === ProjectPermissionSub.ProxiedServices) {
          formVal[subject]!.push({
            [ProjectPermissionProxiedServiceActions.Read]: action.includes(
              ProjectPermissionProxiedServiceActions.Read
            ),
            [ProjectPermissionProxiedServiceActions.Create]: action.includes(
              ProjectPermissionProxiedServiceActions.Create
            ),
            [ProjectPermissionProxiedServiceActions.Edit]: action.includes(
              ProjectPermissionProxiedServiceActions.Edit
            ),
            [ProjectPermissionProxiedServiceActions.Delete]: action.includes(
              ProjectPermissionProxiedServiceActions.Delete
            ),
            [ProjectPermissionProxiedServiceActions.Proxy]: action.includes(
              ProjectPermissionProxiedServiceActions.Proxy
            ),
            [ProjectPermissionProxiedServiceActions.ReportUsage]: action.includes(
              ProjectPermissionProxiedServiceActions.ReportUsage
            ),
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });
          return;
        }

        if (subject === ProjectPermissionSub.ProjectFolderGrant) {
          formVal[subject]!.push({
            [ProjectPermissionProjectFolderGrantActions.ReadGrant]: action.includes(
              ProjectPermissionProjectFolderGrantActions.ReadGrant
            ),
            [ProjectPermissionProjectFolderGrantActions.CreateGrant]: action.includes(
              ProjectPermissionProjectFolderGrantActions.CreateGrant
            ),
            [ProjectPermissionProjectFolderGrantActions.RevokeGrant]: action.includes(
              ProjectPermissionProjectFolderGrantActions.RevokeGrant
            ),
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });
          return;
        }

        if (subject === ProjectPermissionSub.SecretFolders) {
          const canManageAccess = action.includes(
            ProjectPermissionSecretFolderActions.ManageAccess
          );
          const canReadFolder = action.includes(ProjectPermissionActions.Read);
          const canEditFolder = action.includes(ProjectPermissionActions.Edit);
          const canDeleteFolder = action.includes(ProjectPermissionActions.Delete);
          const canCreateFolder = action.includes(ProjectPermissionActions.Create);

          // remove this condition later
          // keeping when old routes create permission with folder read
          if (
            canReadFolder &&
            !canEditFolder &&
            !canDeleteFolder &&
            !canCreateFolder &&
            !canManageAccess
          ) {
            return;
          }

          formVal[subject]!.push({
            read: canReadFolder,
            create: canCreateFolder,
            edit: canEditFolder,
            delete: canDeleteFolder,
            [ProjectPermissionSecretFolderActions.ManageAccess]: canManageAccess,
            conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
            inverted
          });
          return;
        }

        // for other subjects
        const canRead = action.includes(ProjectPermissionActions.Read);
        const canEdit = action.includes(ProjectPermissionActions.Edit);
        const canDelete = action.includes(ProjectPermissionActions.Delete);
        const canCreate = action.includes(ProjectPermissionActions.Create);

        formVal[subject]!.push({
          read: canRead,
          create: canCreate,
          edit: canEdit,
          delete: canDelete,
          conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
          inverted
        });
        return;
      }

      const canRead = action.includes(ProjectPermissionActions.Read);
      const canEdit = action.includes(ProjectPermissionActions.Edit);
      const canDelete = action.includes(ProjectPermissionActions.Delete);
      const canCreate = action.includes(ProjectPermissionActions.Create);

      if (!formVal[subject]) {
        formVal[subject] = [{ conditions: [] }];
      }
      if (canRead) formVal[subject as ProjectPermissionSub.Role]![0].read = true;
      if (canEdit) formVal[subject as ProjectPermissionSub.Role]![0].edit = true;
      if (canCreate) formVal[subject as ProjectPermissionSub.Role]![0].create = true;
      if (canDelete) formVal[subject as ProjectPermissionSub.Role]![0].delete = true;
      return;
    }

    if (subject === ProjectPermissionSub.Certificates) {
      const canRead = action.includes(ProjectPermissionCertificateActions.Read);
      const canEdit = action.includes(ProjectPermissionCertificateActions.Edit);
      const canDelete = action.includes(ProjectPermissionCertificateActions.Delete);
      const canCreate = action.includes(ProjectPermissionCertificateActions.Create);
      const canImport = action.includes(ProjectPermissionCertificateActions.Import);
      const canReadPrivateKey = action.includes(ProjectPermissionCertificateActions.ReadPrivateKey);

      if (!formVal[subject]) formVal[subject] = [];

      // from above statement we are sure it won't be undefined
      formVal[subject]!.push({
        [ProjectPermissionCertificateActions.Read]: canRead,
        [ProjectPermissionCertificateActions.Edit]: canEdit,
        [ProjectPermissionCertificateActions.Create]: canCreate,
        [ProjectPermissionCertificateActions.Delete]: canDelete,
        [ProjectPermissionCertificateActions.ReadPrivateKey]: canReadPrivateKey,
        [ProjectPermissionCertificateActions.Import]: canImport,
        conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
        inverted
      });
      return;
    }

    if (subject === ProjectPermissionSub.HsmConnectors) {
      const canRead = action.includes(ProjectPermissionHsmConnectorActions.Read);
      const canCreate = action.includes(ProjectPermissionHsmConnectorActions.Create);
      const canEdit = action.includes(ProjectPermissionHsmConnectorActions.Edit);
      const canDelete = action.includes(ProjectPermissionHsmConnectorActions.Delete);
      const canTest = action.includes(ProjectPermissionHsmConnectorActions.Test);
      const canAttach = action.includes(ProjectPermissionHsmConnectorActions.Attach);

      if (!formVal[subject]) formVal[subject] = [{}];

      if (canRead) formVal[subject]![0][ProjectPermissionHsmConnectorActions.Read] = true;
      if (canCreate) formVal[subject]![0][ProjectPermissionHsmConnectorActions.Create] = true;
      if (canEdit) formVal[subject]![0][ProjectPermissionHsmConnectorActions.Edit] = true;
      if (canDelete) formVal[subject]![0][ProjectPermissionHsmConnectorActions.Delete] = true;
      if (canTest) formVal[subject]![0][ProjectPermissionHsmConnectorActions.Test] = true;
      if (canAttach) formVal[subject]![0][ProjectPermissionHsmConnectorActions.Attach] = true;
      return;
    }

    if (subject === ProjectPermissionSub.Application) {
      const canRead = action.includes(ProjectPermissionApplicationActions.Read);
      const canList = action.includes(ProjectPermissionApplicationActions.List);
      const canCreate = action.includes(ProjectPermissionApplicationActions.Create);

      if (!formVal[subject]) formVal[subject] = [{}];

      if (canRead) formVal[subject]![0][ProjectPermissionApplicationActions.Read] = true;
      if (canList) formVal[subject]![0][ProjectPermissionApplicationActions.List] = true;
      if (canCreate) formVal[subject]![0][ProjectPermissionApplicationActions.Create] = true;
      return;
    }

    if (subject === ProjectPermissionSub.PkiDiscovery) {
      const canRead = action.includes(ProjectPermissionPkiDiscoveryActions.Read);
      const canCreate = action.includes(ProjectPermissionPkiDiscoveryActions.Create);
      const canEdit = action.includes(ProjectPermissionPkiDiscoveryActions.Edit);
      const canDelete = action.includes(ProjectPermissionPkiDiscoveryActions.Delete);
      const canRunScan = action.includes(ProjectPermissionPkiDiscoveryActions.RunScan);

      if (!formVal[subject]) formVal[subject] = [{}];

      if (canRead) formVal[subject]![0][ProjectPermissionPkiDiscoveryActions.Read] = true;
      if (canCreate) formVal[subject]![0][ProjectPermissionPkiDiscoveryActions.Create] = true;
      if (canEdit) formVal[subject]![0][ProjectPermissionPkiDiscoveryActions.Edit] = true;
      if (canDelete) formVal[subject]![0][ProjectPermissionPkiDiscoveryActions.Delete] = true;
      if (canRunScan) formVal[subject]![0][ProjectPermissionPkiDiscoveryActions.RunScan] = true;
      return;
    }

    if (subject === ProjectPermissionSub.PkiCertificateInstallations) {
      const canRead = action.includes(ProjectPermissionPkiCertificateInstallationActions.Read);
      const canEdit = action.includes(ProjectPermissionPkiCertificateInstallationActions.Edit);
      const canDelete = action.includes(ProjectPermissionPkiCertificateInstallationActions.Delete);

      if (!formVal[subject]) formVal[subject] = [{}];

      if (canRead)
        formVal[subject]![0][ProjectPermissionPkiCertificateInstallationActions.Read] = true;
      if (canEdit)
        formVal[subject]![0][ProjectPermissionPkiCertificateInstallationActions.Edit] = true;
      if (canDelete)
        formVal[subject]![0][ProjectPermissionPkiCertificateInstallationActions.Delete] = true;
      return;
    }

    if (subject === ProjectPermissionSub.CodeSigners) {
      const canRead = action.includes(ProjectPermissionCodeSigningActions.Read);
      const canCreate = action.includes(ProjectPermissionCodeSigningActions.Create);
      const canEdit = action.includes(ProjectPermissionCodeSigningActions.Edit);
      const canDelete = action.includes(ProjectPermissionCodeSigningActions.Delete);
      const canSign = action.includes(ProjectPermissionCodeSigningActions.Sign);

      if (!formVal[subject]) formVal[subject] = [{}];

      if (canRead) formVal[subject]![0][ProjectPermissionCodeSigningActions.Read] = true;
      if (canCreate) formVal[subject]![0][ProjectPermissionCodeSigningActions.Create] = true;
      if (canEdit) formVal[subject]![0][ProjectPermissionCodeSigningActions.Edit] = true;
      if (canDelete) formVal[subject]![0][ProjectPermissionCodeSigningActions.Delete] = true;
      if (canSign) formVal[subject]![0][ProjectPermissionCodeSigningActions.Sign] = true;
      return;
    }

    if (subject === ProjectPermissionSub.Project) {
      const canEdit = action.includes(ProjectPermissionActions.Edit);
      const canDelete = action.includes(ProjectPermissionActions.Delete);
      if (!formVal[subject]) formVal[subject] = [{}];

      // from above statement we are sure it won't be undefined
      if (canEdit) formVal[subject as ProjectPermissionSub.Project]![0].edit = true;
      if (canDelete) formVal[subject as ProjectPermissionSub.Project]![0].delete = true;
      return;
    }

    if (subject === ProjectPermissionSub.SecretApproval) {
      const canCreate = action.includes(ProjectPermissionActions.Create);
      const canDelete = action.includes(ProjectPermissionActions.Delete);
      const canEdit = action.includes(ProjectPermissionActions.Edit);
      const canRead = action.includes(ProjectPermissionActions.Read);

      if (!formVal[subject]) formVal[subject] = [{}];

      // Map actions to the keys defined in ApprovalPolicyActionSchema
      if (canCreate) formVal[subject]![0][ProjectPermissionActions.Create] = true;
      if (canDelete) formVal[subject]![0][ProjectPermissionActions.Delete] = true;
      if (canEdit) formVal[subject]![0][ProjectPermissionActions.Edit] = true;
      if (canRead) formVal[subject]![0][ProjectPermissionActions.Read] = true;
      return;
    }

    if (subject === ProjectPermissionSub.SecretRollback) {
      const canRead = action.includes(ProjectPermissionActions.Read);
      const canCreate = action.includes(ProjectPermissionActions.Create);
      if (!formVal[subject]) formVal[subject] = [{}];

      // from above statement we are sure it won't be undefined
      if (canRead) formVal[subject as ProjectPermissionSub.Member]![0].read = true;
      if (canCreate) formVal[subject as ProjectPermissionSub.Member]![0].create = true;
      return;
    }

    if (subject === ProjectPermissionSub.Cmek) {
      const canRead = action.includes(ProjectPermissionCmekActions.Read);
      const canEdit = action.includes(ProjectPermissionCmekActions.Edit);
      const canDelete = action.includes(ProjectPermissionCmekActions.Delete);
      const canCreate = action.includes(ProjectPermissionCmekActions.Create);
      const canEncrypt = action.includes(ProjectPermissionCmekActions.Encrypt);
      const canDecrypt = action.includes(ProjectPermissionCmekActions.Decrypt);
      const canSign = action.includes(ProjectPermissionCmekActions.Sign);
      const canVerify = action.includes(ProjectPermissionCmekActions.Verify);
      const canGenerateMac = action.includes(ProjectPermissionCmekActions.GenerateMac);
      const canVerifyMac = action.includes(ProjectPermissionCmekActions.VerifyMac);
      const canEncapsulate = action.includes(ProjectPermissionCmekActions.Encapsulate);
      const canDecapsulate = action.includes(ProjectPermissionCmekActions.Decapsulate);
      const canRotate = action.includes(ProjectPermissionCmekActions.Rotate);
      const canExportPrivateKey = action.includes(ProjectPermissionCmekActions.ExportPrivateKey);
      const canPublishPublicKey = action.includes(ProjectPermissionCmekActions.PublishPublicKey);

      if (!formVal[subject]) formVal[subject] = [{}];

      // from above statement we are sure it won't be undefined
      if (canRead) formVal[subject]![0][ProjectPermissionCmekActions.Read] = true;
      if (canEdit) formVal[subject]![0][ProjectPermissionCmekActions.Edit] = true;
      if (canCreate) formVal[subject]![0][ProjectPermissionCmekActions.Create] = true;
      if (canDelete) formVal[subject]![0][ProjectPermissionCmekActions.Delete] = true;
      if (canEncrypt) formVal[subject]![0][ProjectPermissionCmekActions.Encrypt] = true;
      if (canDecrypt) formVal[subject]![0][ProjectPermissionCmekActions.Decrypt] = true;
      if (canSign) formVal[subject]![0][ProjectPermissionCmekActions.Sign] = true;
      if (canVerify) formVal[subject]![0][ProjectPermissionCmekActions.Verify] = true;
      if (canGenerateMac) formVal[subject]![0][ProjectPermissionCmekActions.GenerateMac] = true;
      if (canVerifyMac) formVal[subject]![0][ProjectPermissionCmekActions.VerifyMac] = true;
      if (canEncapsulate) formVal[subject]![0][ProjectPermissionCmekActions.Encapsulate] = true;
      if (canDecapsulate) formVal[subject]![0][ProjectPermissionCmekActions.Decapsulate] = true;
      if (canRotate) formVal[subject]![0][ProjectPermissionCmekActions.Rotate] = true;
      if (canExportPrivateKey)
        formVal[subject]![0][ProjectPermissionCmekActions.ExportPrivateKey] = true;
      if (canPublishPublicKey)
        formVal[subject]![0][ProjectPermissionCmekActions.PublishPublicKey] = true;
      return;
    }

    if (subject === ProjectPermissionSub.Kmip) {
      const canReadClients = action.includes(ProjectPermissionKmipActions.ReadClients);
      const canEditClients = action.includes(ProjectPermissionKmipActions.UpdateClients);
      const canDeleteClients = action.includes(ProjectPermissionKmipActions.DeleteClients);
      const canCreateClients = action.includes(ProjectPermissionKmipActions.CreateClients);
      const canGenerateClientCerts = action.includes(
        ProjectPermissionKmipActions.GenerateClientCertificates
      );

      if (!formVal[subject]) formVal[subject] = [{}];

      // from above statement we are sure it won't be undefined
      if (canReadClients) formVal[subject]![0][ProjectPermissionKmipActions.ReadClients] = true;
      if (canEditClients) formVal[subject]![0][ProjectPermissionKmipActions.UpdateClients] = true;
      if (canCreateClients) formVal[subject]![0][ProjectPermissionKmipActions.CreateClients] = true;
      if (canDeleteClients) formVal[subject]![0][ProjectPermissionKmipActions.DeleteClients] = true;
      if (canGenerateClientCerts)
        formVal[subject]![0][ProjectPermissionKmipActions.GenerateClientCertificates] = true;

      return;
    }

    if (subject === ProjectPermissionSub.SecretScanningDataSources) {
      const canRead = action.includes(ProjectPermissionSecretScanningDataSourceActions.Read);
      const canEdit = action.includes(ProjectPermissionSecretScanningDataSourceActions.Edit);
      const canDelete = action.includes(ProjectPermissionSecretScanningDataSourceActions.Delete);
      const canCreate = action.includes(ProjectPermissionSecretScanningDataSourceActions.Create);
      const canReadScans = action.includes(
        ProjectPermissionSecretScanningDataSourceActions.ReadScans
      );
      const canReadResources = action.includes(
        ProjectPermissionSecretScanningDataSourceActions.ReadResources
      );
      const canTriggerScans = action.includes(
        ProjectPermissionSecretScanningDataSourceActions.TriggerScans
      );

      if (!formVal[subject]) formVal[subject] = [{}];

      // from above statement we are sure it won't be undefined
      if (canRead)
        formVal[subject]![0][ProjectPermissionSecretScanningDataSourceActions.Read] = true;
      if (canEdit)
        formVal[subject]![0][ProjectPermissionSecretScanningDataSourceActions.Edit] = true;
      if (canCreate)
        formVal[subject]![0][ProjectPermissionSecretScanningDataSourceActions.Create] = true;
      if (canDelete)
        formVal[subject]![0][ProjectPermissionSecretScanningDataSourceActions.Delete] = true;
      if (canReadScans)
        formVal[subject]![0][ProjectPermissionSecretScanningDataSourceActions.ReadScans] = true;
      if (canReadResources)
        formVal[subject]![0][ProjectPermissionSecretScanningDataSourceActions.ReadResources] = true;
      if (canTriggerScans)
        formVal[subject]![0][ProjectPermissionSecretScanningDataSourceActions.TriggerScans] = true;

      return;
    }

    if (subject === ProjectPermissionSub.SecretScanningFindings) {
      const canRead = action.includes(ProjectPermissionSecretScanningFindingActions.Read);
      const canUpdate = action.includes(ProjectPermissionSecretScanningFindingActions.Update);

      if (!formVal[subject]) formVal[subject] = [{}];

      // from above statement we are sure it won't be undefined
      if (canRead) formVal[subject]![0][ProjectPermissionSecretScanningFindingActions.Read] = true;
      if (canUpdate)
        formVal[subject]![0][ProjectPermissionSecretScanningFindingActions.Update] = true;

      return;
    }

    if (subject === ProjectPermissionSub.SecretScanningConfigs) {
      const canRead = action.includes(ProjectPermissionSecretScanningConfigActions.Read);
      const canUpdate = action.includes(ProjectPermissionSecretScanningConfigActions.Update);

      if (!formVal[subject]) formVal[subject] = [{}];

      // from above statement we are sure it won't be undefined
      if (canRead) formVal[subject]![0][ProjectPermissionSecretScanningConfigActions.Read] = true;
      if (canUpdate)
        formVal[subject]![0][ProjectPermissionSecretScanningConfigActions.Update] = true;

      return;
    }

    if (subject === ProjectPermissionSub.Commits) {
      const canRead = action.includes(ProjectPermissionCommitsActions.Read);
      const canPerformRollback = action.includes(ProjectPermissionCommitsActions.PerformRollback);

      if (!formVal[subject]) formVal[subject] = [];
      formVal[subject]!.push({
        [ProjectPermissionCommitsActions.Read]: canRead,
        [ProjectPermissionCommitsActions.PerformRollback]: canPerformRollback,
        conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
        inverted
      });
      return;
    }

    if (subject === ProjectPermissionSub.PkiSubscribers) {
      if (!formVal[subject]) formVal[subject] = [];

      formVal[subject]!.push({
        [ProjectPermissionPkiSubscriberActions.Edit]: action.includes(
          ProjectPermissionPkiSubscriberActions.Edit
        ),
        [ProjectPermissionPkiSubscriberActions.Delete]: action.includes(
          ProjectPermissionPkiSubscriberActions.Delete
        ),
        [ProjectPermissionPkiSubscriberActions.Create]: action.includes(
          ProjectPermissionPkiSubscriberActions.Create
        ),
        [ProjectPermissionPkiSubscriberActions.Read]: action.includes(
          ProjectPermissionPkiSubscriberActions.Read
        ),
        [ProjectPermissionPkiSubscriberActions.ListCerts]: action.includes(
          ProjectPermissionPkiSubscriberActions.ListCerts
        ),
        conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
        inverted
      });
      return;
    }

    if (subject === ProjectPermissionSub.CertificateTemplates) {
      if (!formVal[subject]) formVal[subject] = [];

      formVal[subject]!.push({
        [ProjectPermissionPkiTemplateActions.Edit]: action.includes(
          ProjectPermissionPkiTemplateActions.Edit
        ),
        [ProjectPermissionPkiTemplateActions.Delete]: action.includes(
          ProjectPermissionPkiTemplateActions.Delete
        ),
        [ProjectPermissionPkiTemplateActions.Create]: action.includes(
          ProjectPermissionPkiTemplateActions.Create
        ),
        [ProjectPermissionPkiTemplateActions.Read]: action.includes(
          ProjectPermissionPkiTemplateActions.Read
        ),
        [ProjectPermissionPkiTemplateActions.ListCerts]: action.includes(
          ProjectPermissionPkiTemplateActions.ListCerts
        ),
        conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
        inverted
      });

      return;
    }
    if (subject === ProjectPermissionSub.CertificateProfiles) {
      if (!formVal[subject]) formVal[subject] = [];

      formVal[subject]!.push({
        [ProjectPermissionCertificateProfileActions.Edit]: action.includes(
          ProjectPermissionCertificateProfileActions.Edit
        ),
        [ProjectPermissionCertificateProfileActions.Delete]: action.includes(
          ProjectPermissionCertificateProfileActions.Delete
        ),
        [ProjectPermissionCertificateProfileActions.Create]: action.includes(
          ProjectPermissionCertificateProfileActions.Create
        ),
        [ProjectPermissionCertificateProfileActions.Read]: action.includes(
          ProjectPermissionCertificateProfileActions.Read
        ),
        [ProjectPermissionCertificateProfileActions.IssueCert]: action.includes(
          ProjectPermissionCertificateProfileActions.IssueCert
        ),
        [ProjectPermissionCertificateProfileActions.RevealAcmeEabSecret]: action.includes(
          ProjectPermissionCertificateProfileActions.RevealAcmeEabSecret
        ),
        [ProjectPermissionCertificateProfileActions.RotateAcmeEabSecret]: action.includes(
          ProjectPermissionCertificateProfileActions.RotateAcmeEabSecret
        ),
        conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
        inverted
      });

      return;
    }

    if (subject === ProjectPermissionSub.CertificatePolicies) {
      if (!formVal[subject]) formVal[subject] = [];

      formVal[subject]!.push({
        [ProjectPermissionCertificatePolicyActions.Edit]: action.includes(
          ProjectPermissionCertificatePolicyActions.Edit
        ),
        [ProjectPermissionCertificatePolicyActions.Delete]: action.includes(
          ProjectPermissionCertificatePolicyActions.Delete
        ),
        [ProjectPermissionCertificatePolicyActions.Create]: action.includes(
          ProjectPermissionCertificatePolicyActions.Create
        ),
        [ProjectPermissionCertificatePolicyActions.Read]: action.includes(
          ProjectPermissionCertificatePolicyActions.Read
        ),
        conditions: conditions ? convertCaslConditionToFormOperator(conditions) : [],
        inverted
      });

      return;
    }

    if (subject === ProjectPermissionSub.ApprovalRequests) {
      const canRead = action.includes(ProjectPermissionApprovalRequestActions.Read);
      const canCreate = action.includes(ProjectPermissionApprovalRequestActions.Create);

      if (!formVal[subject]) formVal[subject] = [{}];

      if (canRead) formVal[subject]![0][ProjectPermissionApprovalRequestActions.Read] = true;
      if (canCreate) formVal[subject]![0][ProjectPermissionApprovalRequestActions.Create] = true;
    }

    if (subject === ProjectPermissionSub.ApprovalRequestGrants) {
      const canRead = action.includes(ProjectPermissionApprovalRequestGrantActions.Read);
      const canRevoke = action.includes(ProjectPermissionApprovalRequestGrantActions.Revoke);

      if (!formVal[subject]) formVal[subject] = [{}];

      if (canRead) formVal[subject]![0][ProjectPermissionApprovalRequestGrantActions.Read] = true;
      if (canRevoke)
        formVal[subject]![0][ProjectPermissionApprovalRequestGrantActions.Revoke] = true;
    }

    if (subject === ProjectPermissionSub.SecretApprovalRequest) {
      const canRead = action.includes(ProjectPermissionSecretApprovalRequestActions.Read);

      if (!formVal[subject]) formVal[subject] = [{}];

      if (canRead) formVal[subject]![0][ProjectPermissionSecretApprovalRequestActions.Read] = true;
    }

    if (AGENT_VAULT_FORM_SUBJECTS.has(subject)) {
      const agentVaultForm = formVal as Record<string, Record<string, boolean>[]>;
      agentVaultForm[subject] ??= [];
      const rules = agentVaultForm[subject];
      const ruleFor = (isForbid: boolean) => {
        let rule = rules.find((el) => Boolean(el.inverted) === isForbid);
        if (!rule) {
          rule = isForbid ? { inverted: true } : {};
          rules.push(rule);
        }
        return rule;
      };
      // These rules carry no conditions, so a later rule overrides an earlier one outright. A denial stays a Forbid
      // rule of its own: dropping it on save would hand the action back to a member allowed it by another role.
      [action].flat().forEach((value) => {
        ruleFor(Boolean(inverted))[value] = true;
        const overridden = rules.find((el) => Boolean(el.inverted) !== Boolean(inverted));
        if (overridden) delete overridden[value];
      });
      agentVaultForm[subject] = rules.filter((el) =>
        Object.keys(el).some((key) => key !== "inverted")
      );
    }
  });

  return formVal;
};

export const convertFormOperatorToCaslCondition = (
  conditions: { lhs: string; rhs: string; operator: string }[]
) => {
  const caslCondition: Record<string, Partial<TPermissionConditionOperators>> = {};

  const metadataKeyCondition = conditions.find((condition) => condition.lhs === "metadataKey");
  const metadataValueCondition = conditions.find((condition) => condition.lhs === "metadataValue");

  if (metadataKeyCondition || metadataValueCondition) {
    caslCondition.metadata = {
      [PermissionConditionOperators.$ELEMENTMATCH]: {}
    };

    if (metadataKeyCondition) {
      const operator = metadataKeyCondition.operator as PermissionConditionOperators;
      caslCondition.metadata[PermissionConditionOperators.$ELEMENTMATCH]!.key = {
        [metadataKeyCondition.operator]: [
          PermissionConditionOperators.$IN,
          PermissionConditionOperators.$ALL
        ].includes(operator)
          ? metadataKeyCondition.rhs.split(",")
          : metadataKeyCondition.rhs
      };
    }

    if (metadataValueCondition) {
      const operator = metadataValueCondition.operator as PermissionConditionOperators;
      caslCondition.metadata[PermissionConditionOperators.$ELEMENTMATCH]!.value = {
        [metadataValueCondition.operator]: [
          PermissionConditionOperators.$IN,
          PermissionConditionOperators.$ALL
        ].includes(operator)
          ? metadataValueCondition.rhs.split(",")
          : metadataValueCondition.rhs
      };
    }
  }

  conditions.forEach((el) => {
    // these are special fields and handled above
    if (el.lhs === "metadataKey" || el.lhs === "metadataValue") {
      return;
    }
    if (!caslCondition[el.lhs]) caslCondition[el.lhs] = {};
    if (
      el.operator === PermissionConditionOperators.$IN ||
      el.operator === PermissionConditionOperators.$ALL
    ) {
      caslCondition[el.lhs][el.operator] = el.rhs.split(",");
    } else {
      caslCondition[el.lhs][
        el.operator as Exclude<
          PermissionConditionOperators,
          | PermissionConditionOperators.$ALL
          | PermissionConditionOperators.$IN
          | PermissionConditionOperators.$ELEMENTMATCH
        >
      ] = el.rhs;
    }
  });
  return caslCondition;
};

export const formRolePermission2API = (formVal: TFormSchema["permissions"]) => {
  const permissions: TProjectPermission[] = [];
  // other than workspace everything else follows same
  // if in future there is a different follow the above on how workspace is done
  Object.entries(formVal || {}).forEach(([subject, rules]) => {
    (rules ?? []).forEach((actions) => {
      const caslActions = Object.keys(actions).filter(
        (el) => actions?.[el as keyof typeof actions] && el !== "conditions" && el !== "inverted"
      );

      const caslConditions =
        "conditions" in actions
          ? convertFormOperatorToCaslCondition(
              actions.conditions as { lhs: string; rhs: string; operator: string }[]
            )
          : undefined;

      permissions.push({
        action: caslActions,
        subject,
        inverted: (actions as { inverted?: boolean })?.inverted,
        conditions: caslConditions
      });
    });
  });
  return permissions;
};

export const EXCLUDED_PERMISSION_SUBS = [ProjectPermissionSub.SecretRollback];

export type TProjectPermissionObject = {
  [K in ProjectPermissionSub]: {
    title: string;
    description: string;
    actions: {
      label: string;
      description: string;
      value: keyof Omit<
        NonNullable<NonNullable<TFormSchema["permissions"]>[K]>[number],
        "conditions" | "inverted"
      >;
      allowedConditions?: string[];
    }[];
  };
};

export const PROJECT_PERMISSION_OBJECT: TProjectPermissionObject = {
  [ProjectPermissionSub.Secrets]: {
    title: "Secrets",
    description: "Manage secret values, metadata, and access within project environments",
    actions: [
      {
        label: "Read (legacy)",
        description:
          "This is a legacy action and will be removed in the future. Use Describe Secret and Read Value instead.",
        value: ProjectPermissionSecretActions.DescribeAndReadValue
      },
      {
        label: "Describe Secret",
        description:
          "View secret metadata (name, tags, access insights, etc.) without revealing the actual secret value",
        value: ProjectPermissionSecretActions.DescribeSecret
      },
      {
        label: "Read Value",
        description: "Access and view the actual secret value",
        value: ProjectPermissionSecretActions.ReadValue
      },
      {
        label: "Modify",
        description: "Edit existing secrets and their values",
        value: ProjectPermissionSecretActions.Edit
      },
      {
        label: "Remove",
        description: "Delete secrets from the project",
        value: ProjectPermissionSecretActions.Delete
      },
      {
        label: "Create",
        description: "Create new secrets in the project",
        value: ProjectPermissionSecretActions.Create
      }
    ]
  },
  [ProjectPermissionSub.SecretFolders]: {
    title: "Secret Folders",
    description: "Organize secrets into hierarchical folder structures",
    actions: [
      { label: "Create", value: "create", description: "Create new folders to organize secrets" },
      { label: "Modify", value: "edit", description: "Rename or modify folder properties" },
      { label: "Remove", value: "delete", description: "Delete folders and their contents" }
    ]
  },
  [ProjectPermissionSub.SecretImports]: {
    title: "Secret Imports",
    description: "Import and reference secrets from other environments or projects",
    actions: [
      { label: "Read", value: "read", description: "View imported secrets from other projects" },
      { label: "Create", value: "create", description: "Set up new secret imports" },
      { label: "Modify", value: "edit", description: "Change import configuration" },
      { label: "Remove", value: "delete", description: "Remove secret imports" }
    ]
  },
  [ProjectPermissionSub.DynamicSecrets]: {
    title: "Dynamic Secrets",
    description: "Configure auto-rotating credentials for databases and services",
    actions: [
      {
        label: "Read Root Credentials",
        value: ProjectPermissionDynamicSecretActions.ReadRootCredential,
        description: "View the root credentials used for dynamic secret generation"
      },
      {
        label: "Create Root Credentials",
        value: ProjectPermissionDynamicSecretActions.CreateRootCredential,
        description: "Configure new root credentials for dynamic secrets"
      },
      {
        label: "Modify Root Credentials",
        value: ProjectPermissionDynamicSecretActions.EditRootCredential,
        description: "Update existing root credentials configuration"
      },
      {
        label: "Remove Root Credentials",
        value: ProjectPermissionDynamicSecretActions.DeleteRootCredential,
        description: "Delete root credentials configuration"
      },
      {
        label: "Manage Leases",
        value: ProjectPermissionDynamicSecretActions.Lease,
        description: "Create and revoke dynamic secret leases"
      }
    ]
  },
  [ProjectPermissionSub.Cmek]: {
    title: "KMS",
    description: "Manage encryption keys and cryptographic operations",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionCmekActions.Read,
        description: "View KMS keys and their metadata"
      },
      {
        label: "Create",
        value: ProjectPermissionCmekActions.Create,
        description: "Create new KMS encryption keys"
      },
      {
        label: "Modify",
        value: ProjectPermissionCmekActions.Edit,
        description: "Update KMS key configuration"
      },
      {
        label: "Remove",
        value: ProjectPermissionCmekActions.Delete,
        description: "Delete KMS keys"
      },
      {
        label: "Encrypt",
        value: ProjectPermissionCmekActions.Encrypt,
        description: "Use KMS keys to encrypt data"
      },
      {
        label: "Decrypt",
        value: ProjectPermissionCmekActions.Decrypt,
        description: "Use KMS keys to decrypt data"
      },
      {
        label: "Sign",
        value: ProjectPermissionCmekActions.Sign,
        description: "Create cryptographic signatures using KMS keys"
      },
      {
        label: "Verify",
        value: ProjectPermissionCmekActions.Verify,
        description: "Verify signatures using KMS keys"
      },
      {
        label: "Generate MAC",
        value: ProjectPermissionCmekActions.GenerateMac,
        description: "Generate MACs using KMS keys"
      },
      {
        label: "Verify MAC",
        value: ProjectPermissionCmekActions.VerifyMac,
        description: "Verify MACs using KMS keys"
      },
      {
        label: "Encapsulate",
        value: ProjectPermissionCmekActions.Encapsulate,
        description: "Encapsulate shared secrets and wrap data keys using ML-KEM keys"
      },
      {
        label: "Decapsulate",
        value: ProjectPermissionCmekActions.Decapsulate,
        description: "Decapsulate shared secrets and unwrap data keys using ML-KEM keys"
      },
      {
        label: "Rotate",
        value: ProjectPermissionCmekActions.Rotate,
        description: "Rotate KMS key material"
      },
      {
        label: "Export Private Key",
        value: ProjectPermissionCmekActions.ExportPrivateKey,
        description: "Export the private key from KMS (sensitive operation)"
      },
      {
        label: "Publish Public Key",
        value: ProjectPermissionCmekActions.PublishPublicKey,
        description: "Publish a sign-verify key's public key at an unauthenticated JWKS URL"
      }
    ]
  },
  [ProjectPermissionSub.Kms]: {
    title: "Project KMS Configuration",
    description: "Configure key management system settings for the project",
    actions: [
      {
        label: "Modify",
        value: "edit",
        description: "Change KMS configuration settings for the project"
      }
    ]
  },
  [ProjectPermissionSub.Integrations]: {
    title: "Native Integrations",
    description: "Connect secrets to third-party services and platforms",
    actions: [
      { label: "Read", value: "read", description: "View configured integrations" },
      {
        label: "Create",
        value: "create",
        description: "Set up new integrations with external services"
      },
      { label: "Modify", value: "edit", description: "Update integration configuration" },
      { label: "Remove", value: "delete", description: "Delete integrations" }
    ]
  },
  [ProjectPermissionSub.Project]: {
    title: "Project",
    description: "Manage project settings, details, and lifecycle",
    actions: [
      {
        label: "Update project details",
        value: "edit",
        description: "Modify project name, description, and settings"
      },
      {
        label: "Delete project",
        value: "delete",
        description: "Permanently delete the entire project"
      }
    ]
  },
  [ProjectPermissionSub.Role]: {
    title: "Roles",
    description: "Define and configure custom permission roles",
    actions: [
      { label: "Read", value: "read", description: "View roles and their permissions" },
      { label: "Create", value: "create", description: "Create new custom roles" },
      { label: "Modify", value: "edit", description: "Update role permissions and policies" },
      { label: "Remove", value: "delete", description: "Delete custom roles" }
    ]
  },
  [ProjectPermissionSub.Member]: {
    title: "User Management",
    description: "Manage project member access and role assignments",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionMemberActions.Read,
        description: "View project members and their roles"
      },
      {
        label: "Add",
        value: ProjectPermissionMemberActions.Create,
        description: "Invite new users to the project"
      },
      {
        label: "Modify",
        value: ProjectPermissionMemberActions.Edit,
        description: "Change user roles and permissions"
      },
      {
        label: "Remove",
        value: ProjectPermissionMemberActions.Delete,
        description: "Remove users from the project"
      },
      {
        label: "Grant Privileges (Legacy)",
        value: ProjectPermissionMemberActions.GrantPrivileges,
        description:
          "Legacy action that combines role assignment and additional privileges granting without any conditions. Use Assign Roles and Assign Additional Privileges instead."
      },
      {
        label: "Assign Roles",
        value: ProjectPermissionMemberActions.AssignRole,
        description: "Assign or update roles for project members"
      },
      {
        label: "Assign Additional Privileges",
        value: ProjectPermissionMemberActions.AssignAdditionalPrivileges,
        description: "Grant additional privileges to project members"
      },
      {
        label: "Assume Privileges",
        value: ProjectPermissionMemberActions.AssumePrivileges,
        description: "Temporarily assume another user's privileges"
      }
    ]
  },
  [ProjectPermissionSub.Identity]: {
    title: "Machine Identity Management",
    description: "Manage machine identities and their access to secrets",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionIdentityActions.Read,
        description: "View machine identities and their configuration"
      },
      {
        label: "Add",
        value: ProjectPermissionIdentityActions.Create,
        description: "Create new machine identities for automation"
      },
      {
        label: "Modify",
        value: ProjectPermissionIdentityActions.Edit,
        description: "Update machine identity settings"
      },
      {
        label: "Remove",
        value: ProjectPermissionIdentityActions.Delete,
        description: "Delete machine identities"
      },
      {
        label: "Grant Privileges (Legacy)",
        value: ProjectPermissionIdentityActions.GrantPrivileges,
        description:
          "Legacy action that combines role assignment and additional privileges granting without any conditions. Use Assign Roles and Assign Additional Privileges instead."
      },
      {
        label: "Assign Roles",
        value: ProjectPermissionIdentityActions.AssignRole,
        description: "Assign or update roles for machine identities"
      },
      {
        label: "Assign Additional Privileges",
        value: ProjectPermissionIdentityActions.AssignAdditionalPrivileges,
        description: "Grant additional privileges to machine identities"
      },
      {
        label: "Assume Privileges",
        value: ProjectPermissionIdentityActions.AssumePrivileges,
        description: "Temporarily assume another identity's privileges"
      },
      {
        label: "Revoke Auth",
        value: ProjectPermissionIdentityActions.RevokeAuth,
        description: "Revoke authentication for a machine identity"
      },
      {
        label: "Configure Auth Methods",
        value: ProjectPermissionIdentityActions.EditAuth,
        description: "Add or update authentication methods for a machine identity"
      },
      {
        label: "Create Token",
        value: ProjectPermissionIdentityActions.CreateToken,
        description: "Generate access tokens for machine identities"
      },
      {
        label: "Get Token",
        value: ProjectPermissionIdentityActions.GetToken,
        description: "View existing access tokens"
      },
      {
        label: "Delete Token",
        value: ProjectPermissionIdentityActions.DeleteToken,
        description: "Revoke access tokens"
      }
    ]
  },
  [ProjectPermissionSub.Groups]: {
    title: "Group Management",
    description: "Organize users into groups for bulk permission management",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionGroupActions.Read,
        description: "View groups and their members"
      },
      {
        label: "Create",
        value: ProjectPermissionGroupActions.Create,
        description: "Create new user groups"
      },
      {
        label: "Modify",
        value: ProjectPermissionGroupActions.Edit,
        description: "Update group membership and settings"
      },
      {
        label: "Remove",
        value: ProjectPermissionGroupActions.Delete,
        description: "Delete groups"
      },
      {
        label: "Grant Privileges (legacy)",
        value: ProjectPermissionGroupActions.GrantPrivileges,
        description: "Legacy action. Use Assign Roles instead."
      },
      {
        label: "Assign Roles",
        value: ProjectPermissionGroupActions.AssignRole,
        description: "Assign project roles to groups"
      }
    ]
  },
  [ProjectPermissionSub.Webhooks]: {
    title: "Webhooks",
    description: "Configure automated notifications for secret events",
    actions: [
      { label: "Read", value: "read", description: "View configured webhooks" },
      {
        label: "Create",
        value: "create",
        description: "Set up new webhooks for event notifications"
      },
      { label: "Modify", value: "edit", description: "Update webhook configuration and triggers" },
      { label: "Remove", value: "delete", description: "Delete webhooks" }
    ]
  },
  [ProjectPermissionSub.ServiceTokens]: {
    title: "Service Tokens",
    description: "Create and manage tokens for programmatic access",
    actions: [
      { label: "Read", value: "read", description: "View service tokens" },
      {
        label: "Create",
        value: "create",
        description: "Generate new service tokens for API access"
      },
      { label: "Modify", value: "edit", description: "Update service token configuration" },
      { label: "Remove", value: "delete", description: "Revoke service tokens" }
    ]
  },
  [ProjectPermissionSub.HoneyTokens]: {
    title: "Honey Tokens",
    description: "Create and manage honey tokens and triggered events",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionHoneyTokenActions.Read,
        description: "View honey tokens and events"
      },
      {
        label: "Read Credentials",
        value: ProjectPermissionHoneyTokenActions.ReadCredentials,
        description: "Reveal honey token credentials"
      },
      {
        label: "Create",
        value: ProjectPermissionHoneyTokenActions.Create,
        description: "Create honey tokens"
      },
      {
        label: "Modify",
        value: ProjectPermissionHoneyTokenActions.Edit,
        description: "Update honey token metadata and mappings"
      },
      {
        label: "Reset",
        value: ProjectPermissionHoneyTokenActions.Reset,
        description: "Reset triggered honey tokens"
      },
      {
        label: "Revoke",
        value: ProjectPermissionHoneyTokenActions.Revoke,
        description: "Revoke honey tokens and credentials"
      }
    ]
  },
  [ProjectPermissionSub.AgentVaultAccessBundles]: {
    title: "Access Bundles",
    description: "Manage what an agent can reach and who can reach it",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionAgentVaultAccessBundleActions.Read,
        description: "View access bundles and their connections"
      },
      {
        label: "Create",
        value: ProjectPermissionAgentVaultAccessBundleActions.Create,
        description: "Create access bundles and add connections"
      },
      {
        label: "Modify",
        value: ProjectPermissionAgentVaultAccessBundleActions.Edit,
        description: "Update access bundles and their credentials"
      },
      {
        label: "Remove",
        value: ProjectPermissionAgentVaultAccessBundleActions.Delete,
        description: "Delete access bundles"
      },
      {
        label: "Manage Members",
        value: ProjectPermissionAgentVaultAccessBundleActions.ManageMembers,
        description: "Grant and revoke access to a bundle"
      }
    ]
  },
  [ProjectPermissionSub.AgentVaultSessions]: {
    title: "Sessions",
    description: "Mint and revoke the tokens agents run with",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionAgentVaultSessionActions.Read,
        description: "View your own sessions"
      },
      {
        label: "Create",
        value: ProjectPermissionAgentVaultSessionActions.Create,
        description: "Mint a session over access bundles you can reach"
      },
      {
        label: "Edit",
        value: ProjectPermissionAgentVaultSessionActions.Edit,
        description: "Change the label of your own sessions"
      },
      {
        label: "Revoke",
        value: ProjectPermissionAgentVaultSessionActions.Revoke,
        description: "Revoke your own sessions"
      },
      {
        label: "Read Any",
        value: ProjectPermissionAgentVaultSessionActions.ReadAny,
        description: "View everyone's sessions and their session logs"
      },
      {
        label: "Edit Any",
        value: ProjectPermissionAgentVaultSessionActions.EditAny,
        description: "Change the label of anyone's session"
      },
      {
        label: "Revoke Any",
        value: ProjectPermissionAgentVaultSessionActions.RevokeAny,
        description: "Revoke anyone's session"
      },
      {
        label: "Create With Inline Services",
        value: ProjectPermissionAgentVaultSessionActions.CreateWithInlineServices,
        description: "Send services that last only as long as the session"
      },
      {
        label: "Create With Inline Skills",
        value: ProjectPermissionAgentVaultSessionActions.CreateWithInlineSkills,
        description: "Send skills that last only as long as the session"
      }
    ]
  },
  [ProjectPermissionSub.AgentVaultProxies]: {
    title: "Proxies",
    description: "Manage the egress proxies that attach credentials",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionAgentVaultProxyActions.Read,
        description: "View proxies, their health and certificate authority fingerprints"
      },
      {
        label: "Create",
        value: ProjectPermissionAgentVaultProxyActions.Create,
        description: "Register a proxy and issue its enrollment token"
      },
      {
        label: "Modify",
        value: ProjectPermissionAgentVaultProxyActions.Edit,
        description: "Update proxy settings"
      },
      {
        label: "Remove",
        value: ProjectPermissionAgentVaultProxyActions.Delete,
        description: "Delete proxies"
      },
      {
        label: "Issue token",
        value: ProjectPermissionAgentVaultProxyActions.IssueToken,
        description: "Issue a replacement enrollment token for a proxy"
      },
      {
        label: "Revoke",
        value: ProjectPermissionAgentVaultProxyActions.Revoke,
        description: "Revoke a proxy's access token"
      }
    ]
  },
  [ProjectPermissionSub.AgentVaultSkills]: {
    title: "Skills",
    description: "Manage the skills access bundles deliver to agents",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionAgentVaultSkillActions.Read,
        description: "View skills, their versions and files"
      },
      {
        label: "Create",
        value: ProjectPermissionAgentVaultSkillActions.Create,
        description: "Add skills"
      },
      {
        label: "Modify",
        value: ProjectPermissionAgentVaultSkillActions.Edit,
        description: "Publish and restore skill versions"
      },
      {
        label: "Remove",
        value: ProjectPermissionAgentVaultSkillActions.Delete,
        description: "Delete skills"
      }
    ]
  },
  [ProjectPermissionSub.AgentVaultVariables]: {
    title: "Variables",
    description: "Manage the global variables services can use",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionAgentVaultVariableActions.Read,
        description: "View global variables and the services that use them"
      },
      {
        label: "Create",
        value: ProjectPermissionAgentVaultVariableActions.Create,
        description: "Add global variables"
      },
      {
        label: "Modify",
        value: ProjectPermissionAgentVaultVariableActions.Edit,
        description: "Change a global variable's key or value"
      },
      {
        label: "Remove",
        value: ProjectPermissionAgentVaultVariableActions.Delete,
        description: "Delete global variables"
      },
      {
        label: "Read Value",
        value: ProjectPermissionAgentVaultVariableActions.ReadValue,
        description: "Reveal a global variable's value"
      }
    ]
  },
  [ProjectPermissionSub.IacRuns]: {
    title: "Runs",
    description: "Plan and apply infrastructure changes",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionIacRunActions.Read,
        description: "View runs, their plans and logs"
      },
      {
        label: "Plan",
        value: ProjectPermissionIacRunActions.Plan,
        description: "Start runs and speculative plans"
      },
      {
        label: "Apply",
        value: ProjectPermissionIacRunActions.Apply,
        description: "Confirm a plan so it is applied, and discard one"
      },
      {
        label: "Cancel",
        value: ProjectPermissionIacRunActions.Cancel,
        description: "Cancel a run in progress"
      }
    ]
  },
  [ProjectPermissionSub.IacVariables]: {
    title: "Variables",
    description: "Manage the variables passed to runs",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionIacVariableActions.Read,
        description: "View variables (sensitive values are never returned)"
      },
      {
        label: "Create",
        value: ProjectPermissionIacVariableActions.Create,
        description: "Add Terraform variables"
      },
      {
        label: "Modify",
        value: ProjectPermissionIacVariableActions.Edit,
        description: "Change a Terraform variable's key, value or settings"
      },
      {
        label: "Remove",
        value: ProjectPermissionIacVariableActions.Delete,
        description: "Delete Terraform variables"
      },
      {
        label: "Manage environment variables",
        value: ProjectPermissionIacVariableActions.ManageEnvironment,
        description:
          "Add, change and delete environment variables. These can change what a run executes, so this also lets a member read sensitive variables and the raw state"
      }
    ]
  },
  [ProjectPermissionSub.IacState]: {
    title: "State",
    description: "View and protect the project's state",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionIacStateActions.Read,
        description: "View resources, outputs and state versions"
      },
      {
        label: "Read raw state",
        value: ProjectPermissionIacStateActions.ReadRaw,
        description: "Download the raw state file, which can hold secrets"
      },
      {
        label: "Lock",
        value: ProjectPermissionIacStateActions.Lock,
        description: "Lock the project and release your own lock"
      },
      {
        label: "Force unlock",
        value: ProjectPermissionIacStateActions.ForceUnlock,
        description: "Release a lock held by a run or another member, ending that run"
      },
      {
        label: "Import state",
        value: ProjectPermissionIacStateActions.Import,
        description: "Replace the current state with an uploaded state file"
      }
    ]
  },
  [ProjectPermissionSub.IacSettings]: {
    title: "Infrastructure settings",
    description: "Manage the engine, executor and repository",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionIacSettingsActions.Read,
        description: "View the engine, executor and repository settings"
      },
      {
        label: "Modify",
        value: ProjectPermissionIacSettingsActions.Edit,
        description: "Change the engine, executor, auto-apply and repository settings"
      }
    ]
  },
  [ProjectPermissionSub.AgentVaultHooks]: {
    title: "Hooks",
    description: "Manage the hooks that check a service's requests before they are sent",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionAgentVaultHookActions.Read,
        description: "View hooks and use them on services"
      },
      {
        label: "Create",
        value: ProjectPermissionAgentVaultHookActions.Create,
        description: "Add hooks"
      },
      {
        label: "Modify",
        value: ProjectPermissionAgentVaultHookActions.Edit,
        description: "Change a hook's name, description, URL or secret"
      },
      {
        label: "Remove",
        value: ProjectPermissionAgentVaultHookActions.Delete,
        description: "Delete hooks"
      }
    ]
  },
  [ProjectPermissionSub.ProxiedServices]: {
    title: "Proxied Services",
    description: "Manage proxied services and route agent traffic through them",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionProxiedServiceActions.Read,
        description: "View proxied services"
      },
      {
        label: "Create",
        value: ProjectPermissionProxiedServiceActions.Create,
        description: "Create proxied services"
      },
      {
        label: "Modify",
        value: ProjectPermissionProxiedServiceActions.Edit,
        description: "Update proxied service configuration"
      },
      {
        label: "Remove",
        value: ProjectPermissionProxiedServiceActions.Delete,
        description: "Delete proxied services"
      },
      {
        label: "Proxy",
        value: ProjectPermissionProxiedServiceActions.Proxy,
        description: "Route traffic through proxied services (for agent identities)"
      },
      {
        label: "Report Usage",
        value: ProjectPermissionProxiedServiceActions.ReportUsage,
        description: "Record last-used timestamps for proxied services (for the agent proxy)"
      }
    ]
  },
  [ProjectPermissionSub.Settings]: {
    title: "Settings",
    description: "Configure project-level settings and preferences",
    actions: [
      { label: "Read", value: "read", description: "View project settings" },
      { label: "Modify", value: "edit", description: "Change project settings and configuration" }
    ]
  },
  [ProjectPermissionSub.SecretValidationRules]: {
    title: "Secret Validation Rules",
    description: "Define the constraints secrets and generated credentials must satisfy",
    actions: [
      { label: "Read", value: "read", description: "View validation rules" },
      { label: "Create", value: "create", description: "Add validation rules" },
      { label: "Modify", value: "edit", description: "Change validation rules" },
      { label: "Remove", value: "delete", description: "Delete validation rules" }
    ]
  },
  [ProjectPermissionSub.Environments]: {
    title: "Environment Management",
    description: "Create and manage project environments",
    actions: [
      { label: "Read", value: "read", description: "View environments (dev, staging, prod, etc.)" },
      { label: "Create", value: "create", description: "Create new environments" },
      { label: "Modify", value: "edit", description: "Update environment configuration" },
      { label: "Remove", value: "delete", description: "Delete environments" }
    ]
  },
  [ProjectPermissionSub.Commits]: {
    title: "Commits",
    description: "View and manage secret version history",
    actions: [
      {
        label: "View",
        value: ProjectPermissionCommitsActions.Read,
        description: "View secret change history and commits"
      },
      {
        label: "Perform Rollback",
        value: ProjectPermissionCommitsActions.PerformRollback,
        description: "Rollback secrets to a previous commit"
      }
    ]
  },
  [ProjectPermissionSub.Tags]: {
    title: "Tags",
    description: "Organize and categorize secrets with labels",
    actions: [
      { label: "Read", value: "read", description: "View secret tags" },
      { label: "Create", value: "create", description: "Create new tags for organizing secrets" },
      { label: "Modify", value: "edit", description: "Update tag properties" },
      { label: "Remove", value: "delete", description: "Delete tags" }
    ]
  },
  [ProjectPermissionSub.AuditLogs]: {
    title: "Audit Logs",
    description: "View project activity and audit trail, and choose which events are recorded",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionAuditLogsActions.Read,
        description: "View audit logs and security events"
      },
      {
        label: "Edit",
        value: ProjectPermissionAuditLogsActions.Edit,
        description: isInfisicalCloud()
          ? "Choose which audit log event classes the project records"
          : "Choose which audit log event classes the project records and how long it keeps its audit logs"
      }
    ]
  },
  [ProjectPermissionSub.Insights]: {
    title: "Insights",
    description: "View project analytics and insights dashboards, and generate reports",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionInsightsActions.Read,
        description:
          "View secret access volume, locations, auth methods, calendar insights, and reports"
      },
      {
        label: "Generate Report",
        value: ProjectPermissionInsightsActions.GenerateReport,
        description: "Generate new reports"
      },
      {
        label: "Delete Report",
        value: ProjectPermissionInsightsActions.DeleteReport,
        description: "Delete reports"
      }
    ]
  },
  [ProjectPermissionSub.IpAllowList]: {
    title: "IP Allowlist",
    description: "Restrict project access by IP address",
    actions: [
      { label: "Read", value: "read", description: "View IP allowlist configuration" },
      { label: "Create", value: "create", description: "Add IP addresses to the allowlist" },
      { label: "Modify", value: "edit", description: "Update IP allowlist entries" },
      { label: "Remove", value: "delete", description: "Remove IP addresses from the allowlist" }
    ]
  },
  [ProjectPermissionSub.CertificateAuthorities]: {
    title: "Certificate Authorities",
    description: "Manage PKI root and intermediate certificate authorities",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionCertificateAuthorityActions.Read,
        description: "View certificate authorities and their configuration"
      },
      {
        label: "Create",
        value: ProjectPermissionCertificateAuthorityActions.Create,
        description: "Create new certificate authorities"
      },
      {
        label: "Modify",
        value: ProjectPermissionCertificateAuthorityActions.Edit,
        description: "Update certificate authority settings"
      },
      {
        label: "Remove",
        value: ProjectPermissionCertificateAuthorityActions.Delete,
        description: "Delete certificate authorities"
      },
      {
        label: "Issue CA Certificate",
        value: ProjectPermissionCertificateAuthorityActions.IssueCACertificate,
        description: "Issue certificates from a certificate authority"
      },
      {
        label: "Sign Intermediate",
        value: ProjectPermissionCertificateAuthorityActions.SignIntermediate,
        description: "Sign intermediate CA certificates"
      }
    ]
  },
  [ProjectPermissionSub.Certificates]: {
    title: "Certificates",
    description: "Issue and manage X.509 certificates",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionCertificateActions.Read,
        description: "View certificates and their metadata"
      },
      {
        label: "Read Private Key",
        value: ProjectPermissionCertificateActions.ReadPrivateKey,
        description: "Access and view certificate private keys (sensitive operation)"
      },
      {
        label: "Import",
        value: ProjectPermissionCertificateActions.Import,
        description: "Import existing certificates into the system"
      },
      {
        label: "Modify",
        value: ProjectPermissionCertificateActions.Edit,
        description: "Update certificate properties"
      },
      {
        label: "Remove",
        value: ProjectPermissionCertificateActions.Delete,
        description: "Delete certificates"
      }
    ]
  },
  [ProjectPermissionSub.CertificateTemplates]: {
    title: "Certificate Templates",
    description: "Define templates for certificate issuance",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionPkiTemplateActions.Read,
        description: "View certificate templates and their configuration"
      },
      {
        label: "Create",
        value: ProjectPermissionPkiTemplateActions.Create,
        description: "Create new certificate templates"
      },
      {
        label: "Modify",
        value: ProjectPermissionPkiTemplateActions.Edit,
        description: "Update certificate template settings"
      },
      {
        label: "Remove",
        value: ProjectPermissionPkiTemplateActions.Delete,
        description: "Delete certificate templates"
      },
      {
        label: "List Certificates",
        value: ProjectPermissionPkiTemplateActions.ListCerts,
        description: "View certificates issued from a template"
      }
    ]
  },
  [ProjectPermissionSub.CertificateProfiles]: {
    title: "Certificate Profiles",
    description: "Configure certificate profile settings",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionCertificateProfileActions.Read,
        description: "View certificate profiles and their configuration"
      },
      {
        label: "Create",
        value: ProjectPermissionCertificateProfileActions.Create,
        description: "Create new certificate profiles"
      },
      {
        label: "Modify",
        value: ProjectPermissionCertificateProfileActions.Edit,
        description: "Update certificate profile settings"
      },
      {
        label: "Remove",
        value: ProjectPermissionCertificateProfileActions.Delete,
        description: "Delete certificate profiles"
      },
      {
        label: "Request Certificates",
        value: ProjectPermissionCertificateProfileActions.IssueCert,
        description: "Request new certificates using a profile"
      }
    ]
  },
  [ProjectPermissionSub.CertificatePolicies]: {
    title: "Certificate Policies",
    description: "Define policies for certificate lifecycle management",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionCertificatePolicyActions.Read,
        description: "View certificate policies and their rules"
      },
      {
        label: "Create",
        value: ProjectPermissionCertificatePolicyActions.Create,
        description: "Create new certificate policies"
      },
      {
        label: "Modify",
        value: ProjectPermissionCertificatePolicyActions.Edit,
        description: "Update certificate policy rules"
      },
      {
        label: "Remove",
        value: ProjectPermissionCertificatePolicyActions.Delete,
        description: "Delete certificate policies"
      }
    ]
  },
  [ProjectPermissionSub.Application]: {
    title: "Applications",
    description: "Manage services and workloads that issue their own certificates",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionApplicationActions.Read,
        description:
          "See all applications in Certificate Manager. An application's details stay hidden unless you are a member of it"
      },
      {
        label: "List",
        value: ProjectPermissionApplicationActions.List,
        description: "List the applications in Certificate Manager"
      },
      {
        label: "Create",
        value: ProjectPermissionApplicationActions.Create,
        description: "Create new applications"
      }
    ]
  },
  [ProjectPermissionSub.PkiSubscribers]: {
    title: "PKI Subscribers",
    description: "Manage entities that receive certificates",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionPkiSubscriberActions.Read,
        description: "View PKI subscribers and their details"
      },
      {
        label: "Create",
        value: ProjectPermissionPkiSubscriberActions.Create,
        description: "Register new PKI subscribers"
      },
      {
        label: "Modify",
        value: ProjectPermissionPkiSubscriberActions.Edit,
        description: "Update subscriber configuration"
      },
      {
        label: "Remove",
        value: ProjectPermissionPkiSubscriberActions.Delete,
        description: "Remove PKI subscribers"
      },
      {
        label: "List Certificates",
        value: ProjectPermissionPkiSubscriberActions.ListCerts,
        description: "View certificates associated with a subscriber"
      }
    ]
  },
  [ProjectPermissionSub.PkiCollections]: {
    title: "PKI Collections",
    description: "Organize certificates into collections",
    actions: [
      { label: "Read", value: "read", description: "View PKI collections" },
      { label: "Create", value: "create", description: "Create new certificate collections" },
      { label: "Modify", value: "edit", description: "Update collection properties" },
      { label: "Remove", value: "delete", description: "Delete PKI collections" }
    ]
  },
  [ProjectPermissionSub.PkiAlerts]: {
    title: "PKI Alerts",
    description: "Configure certificate expiration and renewal alerts",
    actions: [
      { label: "Read", value: "read", description: "View PKI alerts and notifications" },
      { label: "Create", value: "create", description: "Set up new certificate expiration alerts" },
      { label: "Modify", value: "edit", description: "Update alert configuration" },
      { label: "Remove", value: "delete", description: "Delete PKI alerts" }
    ]
  },
  [ProjectPermissionSub.CertificateInventoryViews]: {
    title: "Inventory Views",
    description: "Manage saved certificate inventory views and filters",
    actions: [
      { label: "Read", value: "read", description: "View saved inventory views" },
      { label: "Create", value: "create", description: "Create new inventory views" },
      { label: "Modify", value: "edit", description: "Update inventory views and toggle sharing" },
      { label: "Remove", value: "delete", description: "Delete inventory views" }
    ]
  },
  [ProjectPermissionSub.SecretApproval]: {
    title: "Approval Policies",
    description: "Define approval workflows for secret changes and access requests",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionActions.Read,
        description: "View approval policies"
      },
      {
        label: "Create",
        value: ProjectPermissionActions.Create,
        description: "Create new approval policies"
      },
      {
        label: "Modify",
        value: ProjectPermissionActions.Edit,
        description: "Update approval policy rules"
      },
      {
        label: "Remove",
        value: ProjectPermissionActions.Delete,
        description: "Delete approval policies"
      }
    ]
  },
  [ProjectPermissionSub.SecretRotation]: {
    title: "Secret Rotation",
    description: "Configure automatic secret rotation policies",
    actions: [
      {
        label: "Read Config",
        value: ProjectPermissionSecretRotationActions.Read,
        description: "View secret rotation configurations"
      },
      {
        label: "Read Generated Credentials",
        value: ProjectPermissionSecretRotationActions.ReadGeneratedCredentials,
        description: "Access rotated credential values"
      },
      {
        label: "Create Config",
        value: ProjectPermissionSecretRotationActions.Create,
        description: "Create new secret rotation configuration"
      },
      {
        label: "Modify Config",
        value: ProjectPermissionSecretRotationActions.Edit,
        description: "Update rotation configuration"
      },
      {
        label: "Remove Config",
        value: ProjectPermissionSecretRotationActions.Delete,
        description: "Delete rotation configurations"
      },
      {
        label: "Rotate Secrets",
        value: ProjectPermissionSecretRotationActions.RotateSecrets,
        description: "Manually trigger secret rotation"
      }
    ]
  },
  [ProjectPermissionSub.SecretRollback]: {
    title: "Secret Rollback",
    description: "Restore secrets to previous versions",
    actions: [
      {
        label: "Perform rollback",
        value: "create",
        description: "Rollback secrets to a previous version"
      },
      { label: "View", value: "read", description: "View rollback history" }
    ]
  },
  [ProjectPermissionSub.SecretSyncs]: {
    title: "Secret Syncs",
    description: "Sync secrets across environments and projects",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionSecretSyncActions.Read,
        description: "View secret sync configurations"
      },
      {
        label: "Create",
        value: ProjectPermissionSecretSyncActions.Create,
        description: "Set up new secret syncs to external destinations"
      },
      {
        label: "Modify",
        value: ProjectPermissionSecretSyncActions.Edit,
        description: "Update sync configuration"
      },
      {
        label: "Remove",
        value: ProjectPermissionSecretSyncActions.Delete,
        description: "Delete secret sync configurations"
      },
      {
        label: "Trigger Syncs",
        value: ProjectPermissionSecretSyncActions.SyncSecrets,
        description: "Manually trigger secret synchronization"
      },
      {
        label: "Import Secrets from Destination",
        value: ProjectPermissionSecretSyncActions.ImportSecrets,
        description: "Import secrets from the sync destination"
      },
      {
        label: "Remove Secrets from Destination",
        value: ProjectPermissionSecretSyncActions.RemoveSecrets,
        description: "Remove synced secrets from the destination"
      }
    ]
  },
  [ProjectPermissionSub.PkiSyncs]: {
    title: "Certificate Syncs",
    description: "Sync certificates across PKI instances",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionPkiSyncActions.Read,
        description: "View certificate sync configurations"
      },
      {
        label: "Create",
        value: ProjectPermissionPkiSyncActions.Create,
        description: "Set up new certificate syncs"
      },
      {
        label: "Modify",
        value: ProjectPermissionPkiSyncActions.Edit,
        description: "Update sync configuration"
      },
      {
        label: "Remove",
        value: ProjectPermissionPkiSyncActions.Delete,
        description: "Delete certificate sync configurations"
      },
      {
        label: "Trigger Syncs",
        value: ProjectPermissionPkiSyncActions.SyncCertificates,
        description: "Manually trigger certificate synchronization"
      },
      {
        label: "Import Certificates from Destination",
        value: ProjectPermissionPkiSyncActions.ImportCertificates,
        description: "Import certificates from the sync destination"
      },
      {
        label: "Remove Certificates from Destination",
        value: ProjectPermissionPkiSyncActions.RemoveCertificates,
        description: "Remove synced certificates from the destination"
      },
      {
        label: "Set Health Check",
        value: ProjectPermissionPkiSyncActions.SetHealthCheckCommand,
        description: "Set the command a sync runs on the destination host before delivering"
      },
      {
        label: "Set Post-Sync Command",
        value: ProjectPermissionPkiSyncActions.SetPostSyncCommand,
        description: "Set the command a sync runs on the destination host after delivering"
      },
      {
        label: "Set Target Host",
        value: ProjectPermissionPkiSyncActions.SetTargetHost,
        description:
          "Choose which host a sync delivers to when using an LDAP connection. The sync authenticates to that host with the connection's credential"
      }
    ]
  },
  [ProjectPermissionSub.PkiDiscovery]: {
    title: "PKI Discovery",
    description: "Discover and inventory certificates",
    actions: [
      {
        label: "Read",
        value: "read",
        description: "View PKI discovery configurations and results"
      },
      { label: "Create", value: "create", description: "Set up new PKI discovery scans" },
      { label: "Modify", value: "edit", description: "Update discovery configuration" },
      { label: "Remove", value: "delete", description: "Delete PKI discovery configurations" },
      { label: "Run Scan", value: "run-scan", description: "Trigger a certificate discovery scan" }
    ]
  },
  [ProjectPermissionSub.PkiCertificateInstallations]: {
    title: "Certificate Installations",
    description: "Install certificates to target systems",
    actions: [
      { label: "Read", value: "read", description: "View certificate installation records" },
      { label: "Modify", value: "edit", description: "Update installation properties" },
      { label: "Remove", value: "delete", description: "Remove certificate installation records" }
    ]
  },
  [ProjectPermissionSub.CodeSigners]: {
    title: "PKI Code Signing",
    description: "Manage signers and signing operations",
    actions: [
      { label: "Read", value: "read", description: "View code signers and signing operations" },
      { label: "Create", value: "create", description: "Create new code signers" },
      { label: "Modify", value: "edit", description: "Update code signer configuration" },
      { label: "Remove", value: "delete", description: "Delete code signers" },
      { label: "Sign", value: "sign", description: "Perform code signing operations" }
    ]
  },
  [ProjectPermissionSub.Kmip]: {
    title: "KMIP",
    description: "Manage keys via KMIP protocol",
    actions: [
      {
        label: "Read Clients",
        value: ProjectPermissionKmipActions.ReadClients,
        description: "View KMIP clients and their configuration"
      },
      {
        label: "Create Clients",
        value: ProjectPermissionKmipActions.CreateClients,
        description: "Register new KMIP clients"
      },
      {
        label: "Modify Clients",
        value: ProjectPermissionKmipActions.UpdateClients,
        description: "Update KMIP client settings"
      },
      {
        label: "Delete Clients",
        value: ProjectPermissionKmipActions.DeleteClients,
        description: "Remove KMIP clients"
      },
      {
        label: "Generate Client Certificates",
        value: ProjectPermissionKmipActions.GenerateClientCertificates,
        description: "Generate authentication certificates for KMIP clients"
      }
    ]
  },
  [ProjectPermissionSub.SecretScanningDataSources]: {
    title: "Secret Scanning Data Sources",
    description: "Configure data sources for secret scanning",
    actions: [
      {
        label: "Read Data Sources",
        value: ProjectPermissionSecretScanningDataSourceActions.Read,
        description: "View configured data sources for secret scanning"
      },
      {
        label: "Create Data Sources",
        value: ProjectPermissionSecretScanningDataSourceActions.Create,
        description: "Add new data sources"
      },
      {
        label: "Modify Data Sources",
        value: ProjectPermissionSecretScanningDataSourceActions.Edit,
        description: "Update data source configuration"
      },
      {
        label: "Delete Data Sources",
        value: ProjectPermissionSecretScanningDataSourceActions.Delete,
        description: "Remove data sources"
      },
      {
        label: "Read Resources",
        value: ProjectPermissionSecretScanningDataSourceActions.ReadResources,
        description: "View discovered resources within data sources"
      },
      {
        label: "Read Scans",
        value: ProjectPermissionSecretScanningDataSourceActions.ReadScans,
        description: "View scan history and results"
      },
      {
        label: "Trigger Scans",
        value: ProjectPermissionSecretScanningDataSourceActions.TriggerScans,
        description: "Manually initiate secret scanning"
      }
    ]
  },
  [ProjectPermissionSub.SecretScanningFindings]: {
    title: "Secret Scanning Findings",
    description: "View and manage detected secret exposures",
    actions: [
      {
        label: "Read Findings",
        value: ProjectPermissionSecretScanningFindingActions.Read,
        description: "View detected secrets and vulnerabilities"
      },
      {
        label: "Update Findings",
        value: ProjectPermissionSecretScanningFindingActions.Update,
        description: "Mark findings as resolved or false positive"
      }
    ]
  },
  [ProjectPermissionSub.SecretScanningConfigs]: {
    title: "Secret Scanning Config",
    description: "Configure secret scanning rules and settings",
    actions: [
      {
        label: "Read Config",
        value: ProjectPermissionSecretScanningConfigActions.Read,
        description: "View secret scanning configuration"
      },
      {
        label: "Update Config",
        value: ProjectPermissionSecretScanningConfigActions.Update,
        description: "Modify scanning rules and settings"
      }
    ]
  },
  [ProjectPermissionSub.SecretEventSubscriptions]: {
    title: "Secret Event Subscriptions",
    description: "Subscribe to secret lifecycle events",
    actions: [
      {
        label: "Subscribe to Creation Events",
        value: ProjectPermissionSecretEventActions.SubscribeToCreationEvents,
        description: "Receive notifications when secrets are created"
      },
      {
        label: "Subscribe to Deletion Events",
        value: ProjectPermissionSecretEventActions.SubscribeToDeletionEvents,
        description: "Receive notifications when secrets are deleted"
      },
      {
        label: "Subscribe to Update Events",
        value: ProjectPermissionSecretEventActions.SubscribeToUpdateEvents,
        description: "Receive notifications when secrets are updated"
      },
      {
        label: "Subscribe to Import Mutation Events",
        value: ProjectPermissionSecretEventActions.SubscribeToImportMutationEvents,
        description: "Receive notifications when secret imports change"
      }
    ]
  },
  [ProjectPermissionSub.AppConnections]: {
    title: "App Connections",
    description: "Manage connections to external platforms and services",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionAppConnectionActions.Read,
        description: "View configured app connections"
      },
      {
        label: "Create",
        value: ProjectPermissionAppConnectionActions.Create,
        description: "Create new connections to external platforms and services"
      },
      {
        label: "Update",
        value: ProjectPermissionAppConnectionActions.Edit,
        description: "Modify app connection settings"
      },
      {
        label: "Delete",
        value: ProjectPermissionAppConnectionActions.Delete,
        description: "Remove app connections"
      },
      {
        label: "Connect",
        value: ProjectPermissionAppConnectionActions.Connect,
        description: "Establish connections to external platforms and services"
      },
      {
        label: "Rotate Credentials",
        value: ProjectPermissionAppConnectionActions.RotateCredentials,
        description: "Rotate credentials for app connections"
      }
    ]
  },
  [ProjectPermissionSub.HsmConnectors]: {
    title: "HSM Connectors",
    description: "Manage HSM Connectors that bridge Infisical to your HSM",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionHsmConnectorActions.Read,
        description: "View HSM Connectors and their configuration (PIN is never returned)"
      },
      {
        label: "Create",
        value: ProjectPermissionHsmConnectorActions.Create,
        description: "Create a new HSM Connector"
      },
      {
        label: "Update",
        value: ProjectPermissionHsmConnectorActions.Edit,
        description: "Edit name, description, key name prefix, routing, or rotate the PIN"
      },
      {
        label: "Delete",
        value: ProjectPermissionHsmConnectorActions.Delete,
        description: "Delete an HSM Connector (blocked if any certificate references it)"
      },
      {
        label: "Verify",
        value: ProjectPermissionHsmConnectorActions.Test,
        description: "Verify the connector reaches the HSM through the gateway"
      },
      {
        label: "Attach",
        value: ProjectPermissionHsmConnectorActions.Attach,
        description:
          "Attach an HSM Connector when issuing a certificate (mints a fresh keypair on the HSM)"
      }
    ]
  },
  [ProjectPermissionSub.ApprovalRequests]: {
    title: "Access Requests",
    description: "View and submit access requests",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionApprovalRequestActions.Read,
        description: "View all pending access requests"
      },
      {
        label: "Create",
        value: ProjectPermissionApprovalRequestActions.Create,
        description: "Submit new access requests"
      }
    ]
  },
  [ProjectPermissionSub.ApprovalRequestGrants]: {
    title: "Access Grants",
    description: "Manage granted access from approved requests",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionApprovalRequestGrantActions.Read,
        description: "View active and past access grants"
      },
      {
        label: "Revoke",
        value: ProjectPermissionApprovalRequestGrantActions.Revoke,
        description: "Revoke active access grants"
      }
    ]
  },
  [ProjectPermissionSub.ProjectFolderGrant]: {
    title: "Project Folder Grants",
    description: "Grant or revoke access to secrets in specific environments and paths",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionProjectFolderGrantActions.ReadGrant,
        description: "View existing project folder grants"
      },
      {
        label: "Create Grant",
        value: ProjectPermissionProjectFolderGrantActions.CreateGrant,
        description: "Grant access to secrets in specified environments and secret paths"
      },
      {
        label: "Revoke Grant",
        value: ProjectPermissionProjectFolderGrantActions.RevokeGrant,
        description: "Revoke previously granted access to secrets"
      }
    ]
  },
  [ProjectPermissionSub.SecretApprovalRequest]: {
    title: "Secret Approval Requests",
    description: "View secret change requests pending approval",
    actions: [
      {
        label: "Read",
        value: ProjectPermissionSecretApprovalRequestActions.Read,
        description: "View pending secret change requests"
      }
    ]
  }
};

const SharedPermissionSubjects = {
  [ProjectPermissionSub.AuditLogs]: true,
  [ProjectPermissionSub.Groups]: true,
  [ProjectPermissionSub.Member]: true,
  [ProjectPermissionSub.Identity]: true,
  [ProjectPermissionSub.Project]: true,
  [ProjectPermissionSub.Role]: true,
  [ProjectPermissionSub.Settings]: true,
  [ProjectPermissionSub.ApprovalRequests]: true,
  [ProjectPermissionSub.ApprovalRequestGrants]: true
};

const SecretsManagerPermissionSubjects = (enabled = false) => ({
  [ProjectPermissionSub.SecretFolders]: enabled,
  [ProjectPermissionSub.SecretImports]: enabled,
  [ProjectPermissionSub.DynamicSecrets]: enabled,
  [ProjectPermissionSub.Secrets]: enabled,
  [ProjectPermissionSub.SecretApproval]: enabled,
  [ProjectPermissionSub.Integrations]: enabled,
  [ProjectPermissionSub.SecretSyncs]: enabled,
  [ProjectPermissionSub.SecretValidationRules]: enabled,
  [ProjectPermissionSub.Kms]: enabled,
  [ProjectPermissionSub.Environments]: enabled,
  [ProjectPermissionSub.Tags]: enabled,
  [ProjectPermissionSub.Webhooks]: enabled,
  [ProjectPermissionSub.IpAllowList]: enabled,
  [ProjectPermissionSub.SecretRollback]: enabled,
  [ProjectPermissionSub.SecretRotation]: enabled,
  [ProjectPermissionSub.ServiceTokens]: enabled,
  [ProjectPermissionSub.HoneyTokens]: enabled,
  [ProjectPermissionSub.ProxiedServices]: enabled,
  [ProjectPermissionSub.Commits]: enabled,
  [ProjectPermissionSub.Insights]: enabled,
  [ProjectPermissionSub.SecretEventSubscriptions]: enabled,
  [ProjectPermissionSub.SecretApprovalRequest]: enabled,
  [ProjectPermissionSub.ProjectFolderGrant]: enabled
});

const KmsPermissionSubjects = (enabled = false) => ({
  [ProjectPermissionSub.Cmek]: enabled,
  [ProjectPermissionSub.Kmip]: enabled
});

const CertificateManagerPermissionSubjects = (enabled = false) => ({
  [ProjectPermissionSub.PkiCollections]: enabled,
  [ProjectPermissionSub.PkiAlerts]: enabled,
  [ProjectPermissionSub.CertificateInventoryViews]: enabled,
  [ProjectPermissionSub.PkiSubscribers]: enabled,
  [ProjectPermissionSub.PkiSyncs]: enabled,
  [ProjectPermissionSub.CertificateAuthorities]: enabled,
  [ProjectPermissionSub.CertificateTemplates]: false, // Hidden from UI, accessible via API only
  [ProjectPermissionSub.CertificateProfiles]: enabled,
  [ProjectPermissionSub.CertificatePolicies]: enabled,
  [ProjectPermissionSub.Application]: enabled,
  [ProjectPermissionSub.Certificates]: enabled,
  [ProjectPermissionSub.PkiDiscovery]: enabled,
  [ProjectPermissionSub.PkiCertificateInstallations]: enabled,
  [ProjectPermissionSub.CodeSigners]: enabled,
  [ProjectPermissionSub.HsmConnectors]: enabled
});

const SecretScanningSubject = (enabled = false) => ({
  [ProjectPermissionSub.SecretScanningDataSources]: enabled,
  [ProjectPermissionSub.SecretScanningFindings]: enabled,
  [ProjectPermissionSub.SecretScanningConfigs]: enabled
});

const AgentVaultPermissionSubjects = (enabled = false) => ({
  [ProjectPermissionSub.AgentVaultAccessBundles]: enabled,
  [ProjectPermissionSub.AgentVaultSessions]: enabled,
  [ProjectPermissionSub.AgentVaultProxies]: enabled,
  [ProjectPermissionSub.AgentVaultSkills]: enabled,
  [ProjectPermissionSub.AgentVaultVariables]: enabled,
  [ProjectPermissionSub.AgentVaultHooks]: enabled
});

const IacPermissionSubjects = (enabled = false) => ({
  [ProjectPermissionSub.IacRuns]: enabled,
  [ProjectPermissionSub.IacVariables]: enabled,
  [ProjectPermissionSub.IacState]: enabled,
  [ProjectPermissionSub.IacSettings]: enabled
});

// scott: this structure ensures we don't forget to add project permissions to their relevant project type
export const ProjectTypePermissionSubjects: Record<
  ProjectType,
  Record<ProjectPermissionSub, boolean>
> = {
  [ProjectType.SecretManager]: {
    ...SharedPermissionSubjects,
    ...AgentVaultPermissionSubjects(),
    ...IacPermissionSubjects(),
    ...SecretsManagerPermissionSubjects(true),
    ...KmsPermissionSubjects(),
    ...CertificateManagerPermissionSubjects(),
    ...SecretScanningSubject(),
    [ProjectPermissionSub.AppConnections]: true,
    // Approval Requests / Grants are not used in Secret Manager (secret approvals use SecretApproval policy)
    [ProjectPermissionSub.ApprovalRequests]: false,
    [ProjectPermissionSub.ApprovalRequestGrants]: false
  },
  [ProjectType.KMS]: {
    ...SharedPermissionSubjects,
    ...AgentVaultPermissionSubjects(),
    ...IacPermissionSubjects(),
    ...KmsPermissionSubjects(true),
    ...SecretsManagerPermissionSubjects(),
    ...CertificateManagerPermissionSubjects(),
    ...SecretScanningSubject(),
    [ProjectPermissionSub.AppConnections]: false
  },
  [ProjectType.CertificateManager]: {
    ...SharedPermissionSubjects,
    ...AgentVaultPermissionSubjects(),
    ...IacPermissionSubjects(),
    ...CertificateManagerPermissionSubjects(true),
    ...KmsPermissionSubjects(),
    ...SecretsManagerPermissionSubjects(),
    ...SecretScanningSubject(),
    [ProjectPermissionSub.AppConnections]: true
  },
  [ProjectType.SecretScanning]: {
    ...SharedPermissionSubjects,
    ...AgentVaultPermissionSubjects(),
    ...IacPermissionSubjects(),
    ...SecretScanningSubject(true),
    ...CertificateManagerPermissionSubjects(),
    ...KmsPermissionSubjects(),
    ...SecretsManagerPermissionSubjects(),
    [ProjectPermissionSub.AppConnections]: true
  },
  [ProjectType.PAM]: {
    ...SharedPermissionSubjects,
    ...AgentVaultPermissionSubjects(),
    ...IacPermissionSubjects(),
    ...SecretScanningSubject(),
    ...CertificateManagerPermissionSubjects(),
    ...KmsPermissionSubjects(),
    ...SecretsManagerPermissionSubjects(),
    [ProjectPermissionSub.AppConnections]: false
  },
  [ProjectType.AgentVault]: {
    ...SharedPermissionSubjects,
    ...AgentVaultPermissionSubjects(true),
    ...IacPermissionSubjects(),
    ...SecretScanningSubject(),
    ...CertificateManagerPermissionSubjects(),
    ...KmsPermissionSubjects(),
    ...SecretsManagerPermissionSubjects(),
    [ProjectPermissionSub.AppConnections]: false
  },
  [ProjectType.InfraManager]: {
    ...SharedPermissionSubjects,
    ...AgentVaultPermissionSubjects(),
    ...IacPermissionSubjects(true),
    ...SecretScanningSubject(),
    ...CertificateManagerPermissionSubjects(),
    ...KmsPermissionSubjects(),
    ...SecretsManagerPermissionSubjects(),
    [ProjectPermissionSub.AppConnections]: true
  }
};

export type RoleTemplate = {
  id: string;
  name: string;
  description: string;
  icon: LucideIcon;
  permissions: { subject: ProjectPermissionSub; actions: string[] }[];
};

const projectManagerTemplate = (
  additionalPermissions: RoleTemplate["permissions"] = []
): RoleTemplate => ({
  id: "project-manager",
  name: "Project Management Policies",
  description: "Grants access to manage project members and settings",
  icon: UsersIcon,
  permissions: [
    {
      subject: ProjectPermissionSub.AuditLogs,
      actions: [ProjectPermissionAuditLogsActions.Read]
    },
    {
      subject: ProjectPermissionSub.Groups,
      actions: Object.values(ProjectPermissionGroupActions).filter(
        (a) => a !== ProjectPermissionGroupActions.GrantPrivileges
      )
    },
    {
      subject: ProjectPermissionSub.Member,
      actions: Object.values(ProjectPermissionMemberActions).filter(
        (a) => a !== ProjectPermissionMemberActions.GrantPrivileges
      )
    },
    {
      subject: ProjectPermissionSub.Identity,
      actions: Object.values(ProjectPermissionIdentityActions).filter(
        (a) => a !== ProjectPermissionIdentityActions.GrantPrivileges
      )
    },
    {
      subject: ProjectPermissionSub.Project,
      actions: [ProjectPermissionActions.Edit, ProjectPermissionActions.Delete]
    },
    { subject: ProjectPermissionSub.Role, actions: Object.values(ProjectPermissionActions) },
    {
      subject: ProjectPermissionSub.Settings,
      actions: [ProjectPermissionActions.Read, ProjectPermissionActions.Edit]
    },
    ...additionalPermissions
  ]
});

export const RoleTemplates: Record<ProjectType, RoleTemplate[]> = {
  [ProjectType.KMS]: [
    {
      id: "kms-viewer",
      name: "KMS Viewing Policies",
      description: "Grants read access to KMS keys and KMIP clients",
      icon: EyeIcon,
      permissions: [
        {
          subject: ProjectPermissionSub.Cmek,
          actions: [ProjectPermissionCmekActions.Read]
        },
        {
          subject: ProjectPermissionSub.Kmip,
          actions: [ProjectPermissionKmipActions.ReadClients]
        }
      ]
    },
    {
      id: "key-editor",
      name: "KMS Key Editing Policies",
      description: "Grants read and edit access to KMS keys",
      icon: KeyRoundIcon,
      permissions: [
        {
          subject: ProjectPermissionSub.Cmek,
          actions: Object.values(ProjectPermissionCmekActions)
        }
      ]
    },
    {
      id: "kmip-editor",
      name: "KMIP Client Editing Policies",
      description: "Grants read and edit access to KMIP clients",
      icon: ServerIcon,
      permissions: [
        {
          subject: ProjectPermissionSub.Kmip,
          actions: Object.values(ProjectPermissionKmipActions)
        }
      ]
    },
    projectManagerTemplate()
  ],
  [ProjectType.CertificateManager]: [
    {
      id: "cert-viewer",
      name: "Certificate Viewing Policies",
      description: "Grants read access to certificates and related resources",
      icon: EyeIcon,
      permissions: [
        {
          subject: ProjectPermissionSub.PkiCollections,
          actions: [ProjectPermissionActions.Read]
        },
        {
          subject: ProjectPermissionSub.PkiAlerts,
          actions: [ProjectPermissionActions.Read]
        },
        {
          subject: ProjectPermissionSub.CertificateInventoryViews,
          actions: Object.values(ProjectPermissionActions)
        },
        {
          subject: ProjectPermissionSub.CertificateAuthorities,
          actions: [ProjectPermissionActions.Read]
        },
        {
          subject: ProjectPermissionSub.CertificateTemplates,
          actions: [ProjectPermissionActions.Read]
        },
        {
          subject: ProjectPermissionSub.Certificates,
          actions: [
            ProjectPermissionCertificateActions.Read,
            ProjectPermissionCertificateActions.ReadPrivateKey
          ]
        },
        {
          subject: ProjectPermissionSub.PkiSyncs,
          actions: [ProjectPermissionPkiSyncActions.Read]
        },
        {
          subject: ProjectPermissionSub.CertificateProfiles,
          actions: [ProjectPermissionCertificateProfileActions.Read]
        }
      ]
    },
    {
      id: "cert-editor",
      name: "Certificate Editing Policies",
      description: "Grants read and edit access to certificates and related resources",
      icon: PencilIcon,
      permissions: [
        {
          subject: ProjectPermissionSub.PkiCollections,
          actions: Object.values(ProjectPermissionActions)
        },
        {
          subject: ProjectPermissionSub.PkiAlerts,
          actions: Object.values(ProjectPermissionActions)
        },
        {
          subject: ProjectPermissionSub.CertificateInventoryViews,
          actions: Object.values(ProjectPermissionActions)
        },
        {
          subject: ProjectPermissionSub.CertificateAuthorities,
          actions: Object.values(ProjectPermissionActions)
        },
        {
          subject: ProjectPermissionSub.CertificateTemplates,
          actions: Object.values(ProjectPermissionActions)
        },
        {
          subject: ProjectPermissionSub.Certificates,
          actions: Object.values(ProjectPermissionCertificateActions)
        },
        {
          subject: ProjectPermissionSub.PkiSyncs,
          actions: Object.values(ProjectPermissionPkiSyncActions)
        },
        {
          subject: ProjectPermissionSub.CertificateProfiles,
          actions: Object.values(ProjectPermissionCertificateProfileActions)
        }
      ]
    },
    projectManagerTemplate()
  ],
  [ProjectType.SecretScanning]: [
    {
      id: "scanning-viewer",
      name: "Secret Scanning Viewing Policies",
      description: "Grants read access to data sources and findings",
      icon: EyeIcon,
      permissions: [
        {
          subject: ProjectPermissionSub.SecretScanningDataSources,
          actions: [
            ProjectPermissionSecretScanningDataSourceActions.Read,
            ProjectPermissionSecretScanningDataSourceActions.ReadResources,
            ProjectPermissionSecretScanningDataSourceActions.ReadScans
          ]
        },
        {
          subject: ProjectPermissionSub.SecretScanningFindings,
          actions: [ProjectPermissionSecretScanningFindingActions.Read]
        },
        {
          subject: ProjectPermissionSub.SecretScanningConfigs,
          actions: [ProjectPermissionSecretScanningConfigActions.Read]
        }
      ]
    },
    {
      id: "scanning-editor",
      name: "Secret Scanning Editing Policies",
      description: "Grants read and edit access to data sources and findings",
      icon: PencilIcon,
      permissions: [
        {
          subject: ProjectPermissionSub.SecretScanningDataSources,
          actions: Object.values(ProjectPermissionSecretScanningDataSourceActions)
        },
        {
          subject: ProjectPermissionSub.SecretScanningFindings,
          actions: Object.values(ProjectPermissionSecretScanningFindingActions)
        },
        {
          subject: ProjectPermissionSub.SecretScanningConfigs,
          actions: [ProjectPermissionSecretScanningConfigActions.Read]
        }
      ]
    },
    projectManagerTemplate([
      {
        subject: ProjectPermissionSub.SecretScanningConfigs,
        actions: Object.values(ProjectPermissionSecretScanningConfigActions)
      }
    ])
  ],
  [ProjectType.SecretManager]: [
    {
      id: "secret-viewer",
      name: "Secret Viewing Policies",
      description: "Grants read access to secrets and related resources",
      icon: EyeIcon,
      permissions: [
        {
          subject: ProjectPermissionSub.SecretRollback,
          actions: [ProjectPermissionActions.Read]
        },
        {
          subject: ProjectPermissionSub.SecretImports,
          actions: [ProjectPermissionActions.Read]
        },
        {
          subject: ProjectPermissionSub.Secrets,
          actions: [
            ProjectPermissionSecretActions.DescribeSecret,
            ProjectPermissionSecretActions.ReadValue
          ]
        },
        {
          subject: ProjectPermissionSub.DynamicSecrets,
          actions: [ProjectPermissionDynamicSecretActions.ReadRootCredential]
        },
        {
          subject: ProjectPermissionSub.Environments,
          actions: [ProjectPermissionActions.Read]
        },
        {
          subject: ProjectPermissionSub.Tags,
          actions: [ProjectPermissionActions.Read]
        },
        {
          subject: ProjectPermissionSub.SecretRotation,
          actions: [ProjectPermissionSecretRotationActions.Read]
        },
        {
          subject: ProjectPermissionSub.Integrations,
          actions: [ProjectPermissionActions.Read]
        },
        {
          subject: ProjectPermissionSub.SecretSyncs,
          actions: [ProjectPermissionSecretSyncActions.Read]
        },
        {
          subject: ProjectPermissionSub.Commits,
          actions: [ProjectPermissionCommitsActions.Read]
        },
        {
          subject: ProjectPermissionSub.HoneyTokens,
          actions: [ProjectPermissionHoneyTokenActions.Read]
        },
        {
          subject: ProjectPermissionSub.ProxiedServices,
          actions: [ProjectPermissionProxiedServiceActions.Read]
        }
      ]
    },
    {
      id: "secret-editor",
      name: "Secret Editing Policies",
      description: "Grants read and edit access to secrets and related resources",
      icon: PencilIcon,
      permissions: [
        {
          subject: ProjectPermissionSub.Environments,
          actions: Object.values(ProjectPermissionActions)
        },
        {
          subject: ProjectPermissionSub.DynamicSecrets,
          actions: Object.values(ProjectPermissionDynamicSecretActions)
        },
        {
          subject: ProjectPermissionSub.Secrets,
          actions: [
            ProjectPermissionSecretActions.DescribeSecret,
            ProjectPermissionSecretActions.ReadValue,
            ProjectPermissionSecretActions.Edit,
            ProjectPermissionSecretActions.Create,
            ProjectPermissionSecretActions.Delete
          ]
        },
        {
          subject: ProjectPermissionSub.SecretRollback,
          actions: [ProjectPermissionActions.Read, ProjectPermissionActions.Create]
        },
        {
          subject: ProjectPermissionSub.Tags,
          actions: Object.values(ProjectPermissionActions)
        },
        {
          subject: ProjectPermissionSub.SecretImports,
          actions: Object.values(ProjectPermissionActions)
        },
        {
          subject: ProjectPermissionSub.SecretRotation,
          actions: Object.values(ProjectPermissionSecretRotationActions)
        },
        {
          subject: ProjectPermissionSub.SecretFolders,
          actions: [
            ProjectPermissionActions.Create,
            ProjectPermissionActions.Edit,
            ProjectPermissionActions.Delete
          ]
        },
        {
          subject: ProjectPermissionSub.Integrations,
          actions: Object.values(ProjectPermissionActions)
        },
        {
          subject: ProjectPermissionSub.SecretSyncs,
          actions: Object.values(ProjectPermissionSecretSyncActions)
        },
        {
          subject: ProjectPermissionSub.Commits,
          actions: Object.values(ProjectPermissionCommitsActions)
        },
        {
          subject: ProjectPermissionSub.HoneyTokens,
          actions: Object.values(ProjectPermissionHoneyTokenActions)
        },
        {
          subject: ProjectPermissionSub.ProxiedServices,
          actions: Object.values(ProjectPermissionProxiedServiceActions)
        }
      ]
    },
    projectManagerTemplate([
      {
        subject: ProjectPermissionSub.IpAllowList,
        actions: Object.values(ProjectPermissionActions)
      },
      {
        subject: ProjectPermissionSub.Kms,
        actions: [ProjectPermissionActions.Edit]
      },
      {
        subject: ProjectPermissionSub.SecretApproval,
        actions: Object.values(ProjectPermissionActions)
      },
      {
        subject: ProjectPermissionSub.ServiceTokens,
        actions: Object.values(ProjectPermissionActions)
      },
      {
        subject: ProjectPermissionSub.HoneyTokens,
        actions: Object.values(ProjectPermissionHoneyTokenActions)
      },
      {
        subject: ProjectPermissionSub.ProxiedServices,
        actions: Object.values(ProjectPermissionProxiedServiceActions)
      },
      {
        subject: ProjectPermissionSub.Webhooks,
        actions: Object.values(ProjectPermissionActions)
      }
    ]),
    {
      id: "agent-proxy",
      name: "Agent Proxy Policies",
      description: "Reads secret values, mints dynamic secret leases, and reports service usage",
      icon: Share2Icon,
      permissions: [
        {
          subject: ProjectPermissionSub.Secrets,
          actions: [
            ProjectPermissionSecretActions.DescribeSecret,
            ProjectPermissionSecretActions.ReadValue
          ]
        },
        {
          subject: ProjectPermissionSub.DynamicSecrets,
          actions: [ProjectPermissionDynamicSecretActions.Lease]
        },
        {
          subject: ProjectPermissionSub.ProxiedServices,
          actions: [ProjectPermissionProxiedServiceActions.ReportUsage]
        }
      ]
    },
    {
      id: "agent",
      name: "Agent Policies",
      description: "Routes traffic through proxied services",
      icon: BotIcon,
      permissions: [
        {
          subject: ProjectPermissionSub.ProxiedServices,
          actions: [ProjectPermissionProxiedServiceActions.Proxy]
        }
      ]
    }
  ],
  [ProjectType.PAM]: [projectManagerTemplate()],
  [ProjectType.AgentVault]: [projectManagerTemplate()],
  [ProjectType.InfraManager]: [projectManagerTemplate()]
};
