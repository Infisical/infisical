import { z } from "zod";

import { PasswordPolicyConfigSchema } from "@app/lib/validator/password-policy";

// What GET and PATCH /api/v1/admin/config return.
export const SanitizedInstanceConfigSchema = z.object({
  id: z.string().uuid(),
  initialized: z.boolean().default(false).nullable().optional(),
  allowSignUp: z.boolean().default(true).nullable().optional(),
  allowedSignUpDomain: z.string().nullable().optional(),
  defaultAuthOrgId: z.string().uuid().nullable().optional(),
  enabledLoginMethods: z.string().array().nullable().optional(),
  authConsentContent: z.string().nullable().optional(),
  pageFrameContent: z.string().nullable().optional(),
  allowedStorageHostnames: z.string().array().nullable().optional(),
  // Set on self-hosted when a newer release exists.
  latestAvailableVersion: z.string().nullable().optional(),
  fipsEnabled: z.boolean().optional(),
  // Instance admin only.
  instanceId: z.string().uuid().optional(),
  createdAt: z.date().optional(),
  trustLdapEmails: z.boolean().nullish(),
  onboardingCompleted: z.boolean().optional(),
  adminIdentityIds: z.string().array().nullable().optional(),
  isMigrationModeOn: z.boolean().optional(),
  isSecretScanningDisabled: z.boolean().optional(),
  isPublicSecretSharingDisabled: z.boolean().optional(),
  v4RolloutPercentage: z.number().int().min(0).max(100).optional(),
  kubernetesAutoFetchServiceAccountToken: z.boolean().optional(),
  paramsFolderSecretDetectionEnabled: z.boolean().optional(),
  isOfflineUsageReportsEnabled: z.boolean().optional(),
  isClickhouseAuditLogEnabled: z.boolean().optional(),
  isInfraManagementEnabled: z.boolean().optional(),
  isInstanceSetupTokenRequired: z.boolean().optional(),
  maxSecretsPerBatchRequest: z.number().int().positive().nullable().optional(),
  defaultAuthOrgSlug: z.string().nullable(),
  defaultAuthOrgAuthEnforced: z.boolean().nullish(),
  defaultAuthOrgAuthMethod: z.string().nullish(),
  passwordPolicy: PasswordPolicyConfigSchema,
  pkcs12PasswordPolicy: PasswordPolicyConfigSchema
});
