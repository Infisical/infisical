import ms from "ms";
import { z } from "zod";

import { ApproverType, BypasserType } from "@app/hooks/api/accessApproval/types";
import { AlertEventType, channelFormSchema, TChannelForm } from "@app/hooks/api/alerts/types";
import { toChannelInput } from "@app/hooks/api/alerts/utils";
import { DelegatedApprovalPolicyType } from "@app/hooks/api/delegatedApprovals/enums";
import { EnforcementLevel, PolicyType } from "@app/hooks/api/policies/enums";

import { getEmptyApprovalStepIndexes } from "./approvalPolicyFormUtils";

const MIN_EXPIRATION_MS = 60 * 1000;
const MAX_EXPIRATION_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_POLICY_SUBJECTS = 100;
const memberEmailSchema = z.string().trim().email().max(255);

export const isValidMemberEmail = (value: string) => memberEmailSchema.safeParse(value).success;

const alertChannelsSchema = z
  .array(channelFormSchema)
  .min(1, "Add at least one channel, or switch this event off.");

const userApproverSchema = z
  .object({
    type: z.literal(ApproverType.User),
    id: z.string().optional(),
    username: memberEmailSchema.optional(),
    name: z.string().optional(),
    isOrgMembershipActive: z.boolean().optional()
  })
  .refine(({ id, username }) => Boolean(id || username), {
    message: "Select a member or enter their exact email address"
  });

const userBypasserSchema = z
  .object({
    type: z.literal(BypasserType.User),
    id: z.string().optional(),
    username: memberEmailSchema.optional(),
    name: z.string().optional(),
    isOrgMembershipActive: z.boolean().optional()
  })
  .refine(({ id, username }) => Boolean(id || username), {
    message: "Select a member or enter their exact email address"
  });

const durationSchema = z
  .string()
  .trim()
  .nullish()
  .superRefine((val, ctx) => {
    if (!val || val === "never") return;
    const parsed = ms(val);

    if (typeof parsed !== "number" || parsed <= 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid duration format. Use formats like '1h', '3d', '72h'."
      });
      return;
    }

    if (parsed < MIN_EXPIRATION_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Duration must be at least 1 minute."
      });
      return;
    }

    if (parsed > MAX_EXPIRATION_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Duration cannot exceed 1 year."
      });
    }
  });

export const serializeAlertChannels = (channels: TChannelForm[]) =>
  JSON.stringify(channels.map(toChannelInput));

type TAlertDraft = {
  enabled: boolean;
  channels: TChannelForm[];
  saved?: { enabled: boolean; channels: string };
};

// A saved alert is only checked and written when it was changed in this sheet, so one the user left alone
// (eg a channel emptied by recipient cleanup) never blocks saving the policy. A switched-off event saves only
// that it's off, so its channels don't count.
export const needsAlertWrite = ({ enabled, channels, saved }: TAlertDraft) => {
  if (!saved) return enabled;
  return (
    enabled !== saved.enabled || (enabled && serializeAlertChannels(channels) !== saved.channels)
  );
};

export const approvalPolicyFormSchema = z
  .object({
    environments: z.array(z.object({ slug: z.string(), name: z.string() })).min(1),
    name: z.string().optional(),
    secretPath: z.string().trim().min(1),
    approvals: z.number().min(1).default(1),
    userApprovers: userApproverSchema.array().default([]),
    groupApprovers: z
      .object({ type: z.literal(ApproverType.Group), id: z.string(), name: z.string().optional() })
      .array()
      .default([]),
    userBypassers: userBypasserSchema.array().default([]),
    groupBypassers: z
      .object({ type: z.literal(BypasserType.Group), id: z.string(), name: z.string().optional() })
      .array()
      .default([]),
    policyType: z.nativeEnum(PolicyType),
    enforcementLevel: z.nativeEnum(EnforcementLevel).default(EnforcementLevel.Hard),
    allowedSelfApprovals: z.boolean().default(true),
    bypassForMachineIdentities: z.boolean().optional().default(false),
    enforceOnSecretImports: z.boolean().default(false),
    sequenceApprovers: z
      .object({
        user: userApproverSchema.array().default([]),
        group: z
          .object({
            type: z.literal(ApproverType.Group),
            id: z.string(),
            name: z.string().optional()
          })
          .array()
          .default([]),
        approvals: z.number().min(1).default(1)
      })
      .array()
      .default([])
      .optional(),
    maxTimePeriod: durationSchema,
    requestExpirationTime: durationSchema,
    requireJustification: z.boolean().default(false),
    isDelegated: z.boolean().default(false),
    delegatedApproval: z
      .object({
        type: z.nativeEnum(DelegatedApprovalPolicyType).optional(),
        connectionId: z.string().optional()
      })
      .optional(),
    alerts: z
      .object({
        eventType: z.nativeEnum(AlertEventType),
        enabled: z.boolean(),
        channels: z.custom<TChannelForm[]>(),
        // The alert as saved when the sheet opened, which a save compares against.
        saved: z
          .object({ alertId: z.string(), enabled: z.boolean(), channels: z.string() })
          .optional()
      })
      .array()
      .default([])
  })
  .superRefine((data, ctx) => {
    data.alerts.forEach((alert, index) => {
      if (!alert.enabled || !needsAlertWrite(alert)) return;
      alertChannelsSchema.safeParse(alert.channels).error?.issues.forEach((issue) => {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: issue.message,
          path: ["alerts", index, "channels", ...issue.path]
        });
      });
    });

    const isDelegatedPolicy = data.policyType === PolicyType.AccessPolicy && data.isDelegated;

    if (!isDelegatedPolicy) {
      const bypasserCount = data.userBypassers.length + data.groupBypassers.length;
      if (bypasserCount > MAX_POLICY_SUBJECTS) {
        ctx.addIssue({
          path: ["userBypassers"],
          code: z.ZodIssueCode.custom,
          message: `Cannot have more than ${MAX_POLICY_SUBJECTS} bypassers`
        });
      }

      data.userBypassers.forEach((bypasser, index) => {
        if (bypasser.isOrgMembershipActive === false) {
          ctx.addIssue({
            path: ["userBypassers", index],
            code: z.ZodIssueCode.custom,
            message: "Inactive users cannot bypass approval policies"
          });
        }
      });
    }

    if (data.policyType === PolicyType.ChangePolicy) {
      const approverCount = data.userApprovers.length + data.groupApprovers.length;

      if (!(data.groupApprovers.length || data.userApprovers.length)) {
        ctx.addIssue({
          path: ["userApprovers"],
          code: z.ZodIssueCode.custom,
          message: "At least one approver should be provided"
        });
        ctx.addIssue({
          path: ["groupApprovers"],
          code: z.ZodIssueCode.custom,
          message: "At least one approver should be provided"
        });
      }

      if (approverCount > MAX_POLICY_SUBJECTS) {
        ctx.addIssue({
          path: ["userApprovers"],
          code: z.ZodIssueCode.custom,
          message: `Cannot have more than ${MAX_POLICY_SUBJECTS} approvers`
        });
      }

      if (!data.groupApprovers.length && data.approvals > data.userApprovers.length) {
        ctx.addIssue({
          path: ["approvals"],
          code: z.ZodIssueCode.custom,
          message: "Minimum approvals cannot be greater than the number of approvers"
        });
      }

      data.userApprovers.forEach((approver, index) => {
        if (approver.isOrgMembershipActive === false) {
          ctx.addIssue({
            path: ["userApprovers", index],
            code: z.ZodIssueCode.custom,
            message: "Inactive users cannot approve policies"
          });
        }
      });
      return;
    }

    if (isDelegatedPolicy) {
      if (!data.delegatedApproval?.type) {
        ctx.addIssue({
          path: ["delegatedApproval", "type"],
          code: z.ZodIssueCode.custom,
          message: "Select a provider"
        });
      }

      if (!data.delegatedApproval?.connectionId) {
        ctx.addIssue({
          path: ["delegatedApproval", "connectionId"],
          code: z.ZodIssueCode.custom,
          message: "Select an app connection"
        });
      }

      return;
    }

    const approvalSteps = data.sequenceApprovers ?? [];
    const approverCount = approvalSteps.reduce(
      (count, step) => count + step.user.length + step.group.length,
      0
    );

    if (approverCount > MAX_POLICY_SUBJECTS) {
      ctx.addIssue({
        path: ["sequenceApprovers"],
        code: z.ZodIssueCode.custom,
        message: `Cannot have more than ${MAX_POLICY_SUBJECTS} approvers`
      });
    }

    if (!approvalSteps.length) {
      ctx.addIssue({
        path: ["sequenceApprovers"],
        code: z.ZodIssueCode.custom,
        message: "At least one approval step should be provided"
      });
    }

    getEmptyApprovalStepIndexes(approvalSteps).forEach((index) => {
      ctx.addIssue({
        path: ["sequenceApprovers", index, "user"],
        code: z.ZodIssueCode.custom,
        message: "Select at least one approver for this step"
      });
    });

    approvalSteps.forEach((step, stepIndex) => {
      if (!step.group.length && step.approvals > step.user.length) {
        ctx.addIssue({
          path: ["sequenceApprovers", stepIndex, "approvals"],
          code: z.ZodIssueCode.custom,
          message: "Minimum approvals cannot be greater than the number of approvers"
        });
      }

      step.user.forEach((approver, approverIndex) => {
        if (approver.isOrgMembershipActive === false) {
          ctx.addIssue({
            path: ["sequenceApprovers", stepIndex, "user", approverIndex],
            code: z.ZodIssueCode.custom,
            message: "Inactive users cannot approve policies"
          });
        }
      });
    });
  });

export type TApprovalPolicyFormSchema = z.infer<typeof approvalPolicyFormSchema>;

export type TPolicyAlertForm = TApprovalPolicyFormSchema["alerts"][number];
