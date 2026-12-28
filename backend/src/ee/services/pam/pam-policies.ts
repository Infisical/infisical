import RE2 from "re2";
import { z } from "zod";

import type { TGatewayReadService } from "@app/domains/platform/gateway/ce/module";
import { BadRequestError } from "@app/lib/errors";

import {
  PamDevicePosturePolicySchema,
  TPamDevicePosturePolicy
} from "../pam-device-posture/pam-device-posture-schemas";
import { PamAccountType } from "./pam-enums";
import { hasPamGatewayNeverConnected, pamGatewayNeverConnectedMessage } from "./pam-gateway-fns";

export enum PamPolicyType {
  RequiresApproval = "requires-approval",
  AllowAutoApproval = "allow-auto-approval",
  AllowBreakGlass = "allow-break-glass",
  RequireMfa = "require-mfa",
  RequireReason = "require-reason",
  MaxSessionDuration = "max-session-duration",
  MaxAccessDuration = "max-access-duration",
  CommandBlocking = "command-blocking",
  OutputMasking = "output-masking",
  MaxRowsReturned = "max-rows-returned",
  DevicePosture = "device-posture"
}

export const PAM_MAX_ACCESS_DURATION_SECONDS = 604_800;

export const PAM_MAX_ROWS_RETURNED_LIMIT = 1_000_000;

export enum PamColumnMaskingMode {
  MaskListed = "deny",
  ShowOnlyListed = "allow"
}

const PAM_COLUMN_MASKING_MAX_RULES = 100;
const PAM_COLUMN_MASKING_MAX_RULE_LENGTH = 255;

export enum PamOutputMaskingPreset {
  Jwt = "jwt",
  CreditCard = "credit-card",
  Ssn = "ssn",
  Email = "email",
  IpAddress = "ip-address",
  PhoneNumber = "phone-number",
  ConnectionString = "connection-string",
  AccountCredentials = "account-credentials"
}

export const PAM_OUTPUT_MASKING_PRESET_PATTERNS: Record<
  Exclude<PamOutputMaskingPreset, PamOutputMaskingPreset.AccountCredentials | PamOutputMaskingPreset.CreditCard>,
  string
> = {
  [PamOutputMaskingPreset.Jwt]: String.raw`\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*`,
  [PamOutputMaskingPreset.ConnectionString]: String.raw`[A-Za-z][A-Za-z0-9+.-]*://[^\s:/@]*:[^\s/"]*@`,
  [PamOutputMaskingPreset.Ssn]: String.raw`\b\d{3}-\d{2}-\d{4}\b`,
  [PamOutputMaskingPreset.Email]: String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`,
  [PamOutputMaskingPreset.IpAddress]: String.raw`\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b`,
  [PamOutputMaskingPreset.PhoneNumber]: String.raw`(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\b\d{2,4})[ .-]\d{3,4}[ .-]\d{3,4}\b|\+\d{10,15}\b`
};

export enum PamSettingType {
  SessionLogMasking = "session-log-masking"
}

export const splitPatternString = (raw: unknown): string[] => {
  if (typeof raw !== "string" || !raw.trim()) return [];
  return raw
    .split(/\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
};

export const patternsStringSchema = (maxPatterns = 20, maxPatternLength = 500) =>
  z
    .string()
    .max(maxPatterns * (maxPatternLength + 1))
    .refine(
      (val) => {
        const patterns = splitPatternString(val);
        return patterns.length <= maxPatterns && patterns.every((p) => p.length <= maxPatternLength);
      },
      { message: `Maximum ${maxPatterns} patterns, each up to ${maxPatternLength} characters` }
    )
    .refine(
      (val) => {
        const patterns = splitPatternString(val);
        return patterns.every((p) => {
          try {
            // eslint-disable-next-line no-new
            new RE2(p);
            return true;
          } catch {
            return false;
          }
        });
      },
      { message: "One or more patterns are not valid regular expressions" }
    );

// Segment counts follow each database's naming: schema.table.column, database.schema.table.column, or
// database.collection.field with any depth of field path.
const COLUMN_RULE_SHAPES: Partial<Record<PamAccountType, { segments: number; exact: boolean; example: string }>> = {
  [PamAccountType.Postgres]: { segments: 3, exact: true, example: "schema.table.column" },
  [PamAccountType.Snowflake]: { segments: 4, exact: true, example: "database.schema.table.column" },
  [PamAccountType.MongoDB]: { segments: 3, exact: false, example: "database.collection.field" }
};

const ruleSegments = (rule: string) => rule.split(".");

const columnRuleSchema = z
  .string()
  .trim()
  .min(1)
  .max(PAM_COLUMN_MASKING_MAX_RULE_LENGTH)
  .refine((rule) => ruleSegments(rule).every((segment) => segment.trim() === segment && segment.length > 0), {
    message: "Each column rule is a dot-separated path with no empty segments or surrounding spaces"
  });

const columnMaskingShape = {
  mode: z.nativeEnum(PamColumnMaskingMode),
  rules: z
    .array(columnRuleSchema)
    .max(PAM_COLUMN_MASKING_MAX_RULES)
    .transform((rules) => [...new Set(rules)])
    .default([])
};

// With an account type this validates a save, which refuses keys it doesn't know (a misspelled rules would save
// no rules) and quoted names. Without one it reads a stored policy, which has to keep working when a newer
// version stored something this one would refuse, or the whole Output Masking policy would be dropped.
const columnMaskingSchema = (accountType?: PamAccountType) => {
  const object: z.ZodObject<typeof columnMaskingShape, z.UnknownKeysParam> = accountType
    ? z.object(columnMaskingShape).strict()
    : z.object(columnMaskingShape);
  return object.superRefine((value, ctx) => {
    const shape = (accountType && COLUMN_RULE_SHAPES[accountType]) || { segments: 3, exact: false };
    value.rules.forEach((rule, index) => {
      // The gateway compares names as written, so a SQL-quoted name never matches the column it means.
      if (accountType && ruleSegments(rule).some((segment) => segment.startsWith('"') || segment.endsWith('"'))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rules", index],
          message: `Column rule '${rule}' must be written without quotes, as '${rule.replace(/"/g, "")}'`
        });
        return;
      }
      const count = ruleSegments(rule).length;
      const fits = shape.exact ? count === shape.segments : count >= shape.segments;
      if (!fits) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rules", index],
          message: `Column rule '${rule}' must have the form ${"example" in shape ? shape.example : "schema.table.column"}`
        });
      }
    });
  });
};

const outputMaskingSchema = (accountType?: PamAccountType) =>
  z.object({
    presets: z
      .array(z.nativeEnum(PamOutputMaskingPreset))
      .max(Object.values(PamOutputMaskingPreset).length)
      .transform((presets) => [...new Set(presets)])
      .default([]),
    patterns: patternsStringSchema().default(""),
    columns:
      accountType && !COLUMN_RULE_SHAPES[accountType]
        ? z.undefined({ invalid_type_error: "Column masking isn't available for this account type" })
        : columnMaskingSchema(accountType).optional()
  });

const PamOutputMaskingSchema = outputMaskingSchema();

type TPamPolicyTypeOverride = {
  description?: string;
  schema?: z.ZodTypeAny;
};

type TPamPolicyDefinition = {
  label: string;
  description: string;
  appliesTo: PamAccountType[] | "all";
  schema: z.ZodTypeAny;
  typeOverrides?: Partial<Record<PamAccountType, TPamPolicyTypeOverride>>;
};

export const PAM_POLICY_DEFINITIONS: Record<PamPolicyType, TPamPolicyDefinition> = {
  [PamPolicyType.RequiresApproval]: {
    label: "Require Approval",
    description: "Users must request and receive approval before launching sessions and viewing credentials.",
    appliesTo: "all",
    schema: z.boolean()
  },
  [PamPolicyType.AllowAutoApproval]: {
    label: "Allow Auto-Approval",
    description:
      "Requests are approved instantly when they pass one of the folder's auto-approval rules. Set the rules under the folder's Approvals tab.",
    appliesTo: "all",
    schema: z.boolean()
  },
  [PamPolicyType.AllowBreakGlass]: {
    label: "Allow Break-Glass",
    description:
      "Designated break-glass users can grant themselves access in an emergency, without an approver. Has no effect until a folder admin names them under the folder's Approvals tab.",
    appliesTo: "all",
    schema: z.boolean()
  },
  [PamPolicyType.MaxAccessDuration]: {
    label: "Max Access Duration",
    description:
      "Longest access an approval request can ask for, in seconds (60 to 604800). Defaults to 7 days. Applies to new approvals; each session is still limited by Max Session Duration.",
    appliesTo: "all",
    schema: z.number().int().min(60).max(PAM_MAX_ACCESS_DURATION_SECONDS),
    typeOverrides: {
      [PamAccountType.AwsIam]: {
        description:
          "Longest access an approval request can ask for, in seconds (900 to 604800). Defaults to 7 days. Applies to new approvals; each session is still limited by Max Session Duration.",
        schema: z.number().int().min(900).max(PAM_MAX_ACCESS_DURATION_SECONDS)
      }
    }
  },
  [PamPolicyType.RequireMfa]: {
    label: "Require MFA",
    description: "Users must re-authenticate with MFA before accessing.",
    appliesTo: "all",
    schema: z.boolean()
  },
  [PamPolicyType.RequireReason]: {
    label: "Require Reason",
    description: "Users must provide a reason before accessing.",
    appliesTo: "all",
    schema: z.boolean()
  },
  [PamPolicyType.DevicePosture]: {
    label: "Require Device Posture",
    description: "Users must connect from a company device that passes the checks you choose.",
    appliesTo: "all",
    schema: PamDevicePosturePolicySchema
  },
  [PamPolicyType.MaxSessionDuration]: {
    label: "Max Session Duration",
    description:
      "Maximum length of a single session in seconds (60 to 86400). It doesn't limit how long approved access lasts.",
    appliesTo: "all",
    schema: z.number().int().min(60).max(86400),
    typeOverrides: {
      [PamAccountType.AwsIam]: {
        description:
          "Maximum length of a single session in seconds (900 to 86400). CLI sessions without a gateway, and all web sessions, end after 3600 seconds. It doesn't limit how long approved access lasts.",
        schema: z.number().int().min(900).max(86400)
      }
    }
  },
  [PamPolicyType.CommandBlocking]: {
    label: "Command Blocking",
    description: "Matching commands will be rejected (one regex per line).",
    appliesTo: [PamAccountType.SSH, PamAccountType.Snowflake, PamAccountType.ClickHouse],
    schema: patternsStringSchema(),
    typeOverrides: {
      [PamAccountType.Snowflake]: {
        description: "Matching SQL statements will be rejected (one regex per line)."
      },
      [PamAccountType.ClickHouse]: {
        description: "Matching SQL statements will be rejected (one regex per line)."
      }
    }
  },
  [PamPolicyType.OutputMasking]: {
    label: "Output Masking",
    description: "Matching output is replaced with [MASKED] before the user sees it.",
    appliesTo: [PamAccountType.SSH, PamAccountType.Postgres, PamAccountType.Snowflake, PamAccountType.MongoDB],
    schema: PamOutputMaskingSchema,
    typeOverrides: {
      [PamAccountType.SSH]: { schema: outputMaskingSchema(PamAccountType.SSH) },
      [PamAccountType.Postgres]: {
        description:
          "Masks listed columns and matching text in query results. Masked text becomes [MASKED], and other masked values are returned as NULL.",
        schema: outputMaskingSchema(PamAccountType.Postgres)
      },
      [PamAccountType.Snowflake]: {
        description:
          "Masks listed columns and matching text in query results. Masked text becomes [MASKED], and other masked values are returned as NULL.",
        schema: outputMaskingSchema(PamAccountType.Snowflake)
      },
      [PamAccountType.MongoDB]: {
        description:
          "Masks listed fields and matching text in query results. Masked text becomes [MASKED], and other masked values are returned as null.",
        schema: outputMaskingSchema(PamAccountType.MongoDB)
      }
    }
  },
  [PamPolicyType.MaxRowsReturned]: {
    label: "Max Rows Returned",
    description:
      "Most rows a query sends back to the user (1 to 1000000). The query still runs in full, and the user is told how many rows were held back.",
    appliesTo: [PamAccountType.Postgres, PamAccountType.Snowflake, PamAccountType.MongoDB],
    schema: z.number().int().min(1).max(PAM_MAX_ROWS_RETURNED_LIMIT),
    typeOverrides: {
      [PamAccountType.Snowflake]: {
        description:
          "Most rows a query sends back to the user (1 to 1000000). Snowflake results already stop at 10000 rows. The query still runs in full, and the user is told how many rows were held back."
      },
      [PamAccountType.MongoDB]: {
        description:
          "Most documents a cursor sends back to the user (1 to 1000000). Once it is reached, the rest are discarded and the cursor is closed."
      }
    }
  }
};

export const MaxAccessDurationSecondsResponseSchema = z
  .number()
  .int()
  .nullable()
  .describe(
    "Longest access an approval request can ask for, in seconds, from the account's template. Approval grants at most this long. Null means the 7-day limit applies"
  );

export const PamPolicyDescriptorSchema = z.object({
  key: z.nativeEnum(PamPolicyType),
  label: z.string(),
  description: z.string()
});

export const policyAppliesTo = (policy: PamPolicyType, accountType: PamAccountType): boolean => {
  const { appliesTo } = PAM_POLICY_DEFINITIONS[policy];
  return appliesTo === "all" || appliesTo.includes(accountType);
};

// Snowflake and MongoDB masking needs a gateway that advertises columnMasking, so turning it on for their new
// templates would stop sessions on gateways that haven't been updated yet.
const OUTPUT_MASKING_ON_BY_DEFAULT = [PamAccountType.SSH, PamAccountType.Postgres];

export const defaultTemplatePolicies = (accountType: PamAccountType): Record<string, unknown> | undefined =>
  OUTPUT_MASKING_ON_BY_DEFAULT.includes(accountType)
    ? { [PamPolicyType.OutputMasking]: { presets: [PamOutputMaskingPreset.AccountCredentials], patterns: "" } }
    : undefined;

export const getApplicablePolicies = (accountType: PamAccountType) =>
  (Object.entries(PAM_POLICY_DEFINITIONS) as [PamPolicyType, TPamPolicyDefinition][])
    .filter(([key]) => policyAppliesTo(key, accountType))
    .map(([key, def]) => {
      const override = def.typeOverrides?.[accountType];
      return { key, label: def.label, description: override?.description ?? def.description };
    });

export type TValidatePolicyValuesResult = { ok: true; data: Record<string, unknown> } | { ok: false; message: string };

export const validatePolicyValues = (
  accountType: PamAccountType,
  policies: Record<string, unknown> | null | undefined
): TValidatePolicyValuesResult => {
  if (!policies) return { ok: true, data: {} };

  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(policies)) {
    const validPolicies = getApplicablePolicies(accountType)
      .map((p) => p.key)
      .join(", ");

    if (!(key in PAM_POLICY_DEFINITIONS)) {
      return {
        ok: false,
        message: `Unknown PAM policy '${key}'. Valid policies for ${accountType}: ${validPolicies}`
      };
    }

    const policy = key as PamPolicyType;
    if (!policyAppliesTo(policy, accountType)) {
      return {
        ok: false,
        message: `Policy '${key}' does not apply to account type '${accountType}'. Valid policies for ${accountType}: ${validPolicies}`
      };
    }

    const def = PAM_POLICY_DEFINITIONS[policy];
    const schema = def.typeOverrides?.[accountType]?.schema ?? def.schema;
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const reason = parsed.error.issues.map((issue) => issue.message).join("; ");
      return { ok: false, message: `Invalid configuration for policy '${key}': ${reason}` };
    }
    data[key] = parsed.data;
  }

  return { ok: true, data };
};

export const resolvePolicy = (policyMap: unknown, policy: PamPolicyType): unknown => {
  if (!policyMap || typeof policyMap !== "object") return null;
  const parsed = PAM_POLICY_DEFINITIONS[policy].schema.safeParse((policyMap as Record<string, unknown>)[policy]);
  return parsed.success ? parsed.data : null;
};

export type TPamAccessControls = {
  requiresApproval: boolean;
  allowAutoApproval: boolean;
  allowBreakGlass: boolean;
  requireReason: boolean;
  requireMfa: boolean;
  maxSessionDurationSeconds: number | null;
  maxAccessDurationSeconds: number | null;
  devicePosture: TPamDevicePosturePolicy | null;
};

const PamPolicyRulePatternSchema = z.object({ patterns: z.array(z.string()) });

const PamSessionLogMaskingRuleSchema = PamPolicyRulePatternSchema.extend({
  builtInDetection: z.boolean()
});

export const PamPolicyRulesSchema = z
  .object({
    [PamPolicyType.CommandBlocking]: PamPolicyRulePatternSchema.optional(),
    [PamPolicyType.OutputMasking]: PamPolicyRulePatternSchema.extend({
      accountCredentials: z.boolean(),
      creditCards: z.boolean(),
      columns: z.object({ mode: z.nativeEnum(PamColumnMaskingMode), rules: z.array(z.string()) }).optional()
    }).optional(),
    [PamPolicyType.MaxRowsReturned]: z.object({ maxRows: z.number().int() }).optional(),
    [PamSettingType.SessionLogMasking]: PamSessionLogMaskingRuleSchema.optional()
  })
  .nullable()
  .optional();

export type TPamPolicyRules = z.infer<typeof PamPolicyRulesSchema>;

/**
 * Assembles the rules the gateway enforces during a session.
 *
 * The masking arm is emitted whenever built-in detection is on, even with no custom patterns —
 * an empty pattern list is no longer the same thing as "no masking".
 */
export const buildPamPolicyRules = ({
  commandBlockingPatterns,
  outputMasking = null,
  maxRowsReturned = null,
  maskingPatterns,
  maskingBuiltInDetection
}: {
  commandBlockingPatterns: string[];
  outputMasking?: TPamOutputMaskingRule | null;
  maxRowsReturned?: number | null;
  maskingPatterns: string[];
  maskingBuiltInDetection: boolean;
}): TPamPolicyRules => {
  const rules: Record<string, unknown> = {};

  if (commandBlockingPatterns.length > 0) {
    rules[PamPolicyType.CommandBlocking] = { patterns: commandBlockingPatterns };
  }

  if (outputMasking) {
    rules[PamPolicyType.OutputMasking] = outputMasking;
  }

  if (maxRowsReturned) {
    rules[PamPolicyType.MaxRowsReturned] = { maxRows: maxRowsReturned };
  }

  if (maskingBuiltInDetection || maskingPatterns.length > 0) {
    rules[PamSettingType.SessionLogMasking] = {
      patterns: maskingPatterns,
      builtInDetection: maskingBuiltInDetection
    };
  }

  return Object.keys(rules).length > 0 ? (rules as TPamPolicyRules) : null;
};

type TPamColumnMaskingRule = { mode: PamColumnMaskingMode; rules: string[] };

type TPamOutputMaskingRule = {
  patterns: string[];
  accountCredentials: boolean;
  creditCards: boolean;
  columns?: TPamColumnMaskingRule;
};

// The gateway handles account credentials (it already holds them) and card numbers (a Luhn check isn't a regex).
export const resolveOutputMasking = (
  policyMap: unknown,
  accountType?: PamAccountType
): TPamOutputMaskingRule | null => {
  const masking = resolvePolicy(policyMap, PamPolicyType.OutputMasking) as z.infer<
    typeof PamOutputMaskingSchema
  > | null;
  if (!masking) return null;

  const presets = (
    Object.keys(PAM_OUTPUT_MASKING_PRESET_PATTERNS) as (keyof typeof PAM_OUTPUT_MASKING_PRESET_PATTERNS)[]
  )
    .filter((preset) => masking.presets.includes(preset))
    .map((preset) => PAM_OUTPUT_MASKING_PRESET_PATTERNS[preset]);
  const patterns = [...presets, ...splitPatternString(masking.patterns)];
  const accountCredentials = masking.presets.includes(PamOutputMaskingPreset.AccountCredentials);
  const creditCards = masking.presets.includes(PamOutputMaskingPreset.CreditCard);

  // Mask-listed with nothing listed masks nothing, but show-only with nothing listed masks every column.
  const supportsColumns = !accountType || Boolean(COLUMN_RULE_SHAPES[accountType]);
  const columns =
    supportsColumns &&
    masking.columns &&
    (masking.columns.mode === PamColumnMaskingMode.ShowOnlyListed || masking.columns.rules.length > 0)
      ? { mode: masking.columns.mode, rules: masking.columns.rules }
      : undefined;

  if (patterns.length === 0 && !accountCredentials && !creditCards && !columns) return null;
  return columns
    ? { patterns, accountCredentials, creditCards, columns }
    : { patterns, accountCredentials, creditCards };
};

export const resolveMaxRowsReturned = (policyMap: unknown): number | null => {
  const maxRows = resolvePolicy(policyMap, PamPolicyType.MaxRowsReturned);
  return typeof maxRows === "number" ? maxRows : null;
};

// The capability each result rule needs. A gateway that only knows outputMasking ignores column rules and
// enforces nothing for Snowflake or MongoDB.
const resultPolicyCapabilities = (account: { accountType: string; templatePolicies: unknown }): string[] => {
  const accountType = account.accountType as PamAccountType;
  const required: string[] = [];

  if (policyAppliesTo(PamPolicyType.OutputMasking, accountType)) {
    const masking = resolveOutputMasking(account.templatePolicies, accountType);
    if (masking) {
      const needsColumnMasking =
        Boolean(masking.columns) || accountType === PamAccountType.Snowflake || accountType === PamAccountType.MongoDB;
      required.push(needsColumnMasking ? "columnMasking" : "outputMasking");
    }
  }

  if (
    policyAppliesTo(PamPolicyType.MaxRowsReturned, accountType) &&
    resolveMaxRowsReturned(account.templatePolicies) !== null
  ) {
    required.push("maxRowsReturned");
  }

  return required;
};

// An older gateway ignores rules it does not know, so a session with result rules only goes to a gateway that enforces them.
// How an error names the result policies an account uses, such as "output masking and row limit".
export const resultPolicyNames = (account: { accountType: string; templatePolicies: unknown }): string => {
  const required = resultPolicyCapabilities(account);
  const masks = required.some((capability) => capability !== "maxRowsReturned");
  const limits = required.includes("maxRowsReturned");
  return [masks && "output masking", limits && "row limit"].filter(Boolean).join(" and ");
};

export const resultPolicyGatewayOptions = (account: {
  accountType: string;
  templatePolicies: unknown;
}): { filter?: (gateway: { capabilities?: unknown }) => boolean; unavailableMessage?: string } => {
  const required = resultPolicyCapabilities(account);
  if (required.length === 0) return {};

  const policies = resultPolicyNames(account);
  return {
    filter: (gateway) => {
      const capabilities = (gateway.capabilities ?? {}) as Record<string, unknown>;
      return required.every((capability) => capabilities[capability] === true);
    },
    unavailableMessage: `No healthy gateway in this account's gateway pool can enforce this account's ${policies}. Update the pool's gateways to the latest version.`
  };
};

// An older gateway ignores rules it does not know, which would show the user unmasked or unlimited results. A pool
// filters its members with resultPolicyGatewayOptions, but a gateway the account names directly is checked here.
export const assertGatewayEnforcesResultPolicies = async (
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById">,
  gatewayId: string,
  account: { accountType: string; templatePolicies: unknown }
) => {
  const { filter } = resultPolicyGatewayOptions(account);
  if (!filter) return;
  const gateway = await gatewayReadService.findGatewayById({ gatewayId });
  if (gateway && hasPamGatewayNeverConnected(gateway)) {
    throw new BadRequestError({ message: pamGatewayNeverConnectedMessage(gateway.name) });
  }
  if (!gateway || !filter(gateway)) {
    throw new BadRequestError({
      message: `Gateway '${gateway?.name ?? gatewayId}' must be updated to the latest version before it can enforce this account's ${resultPolicyNames(account)}`
    });
  }
};

// A stored policy that no longer parses still requires a device check, which then fails closed
const resolveDevicePosture = (policyMap: unknown): TPamDevicePosturePolicy | null => {
  const raw =
    policyMap && typeof policyMap === "object"
      ? (policyMap as Record<string, unknown>)[PamPolicyType.DevicePosture]
      : undefined;
  if (raw === undefined || raw === null) return null;
  return (resolvePolicy(policyMap, PamPolicyType.DevicePosture) as TPamDevicePosturePolicy | null) ?? { providers: [] };
};

export const resolveAccessControls = (policyMap: unknown): TPamAccessControls => {
  const duration = resolvePolicy(policyMap, PamPolicyType.MaxSessionDuration);
  const accessDuration = resolvePolicy(policyMap, PamPolicyType.MaxAccessDuration);
  const requiresApproval = resolvePolicy(policyMap, PamPolicyType.RequiresApproval) === true;
  return {
    requiresApproval,
    allowAutoApproval: requiresApproval && resolvePolicy(policyMap, PamPolicyType.AllowAutoApproval) === true,
    allowBreakGlass: requiresApproval && resolvePolicy(policyMap, PamPolicyType.AllowBreakGlass) === true,
    requireReason: resolvePolicy(policyMap, PamPolicyType.RequireReason) === true,
    requireMfa: resolvePolicy(policyMap, PamPolicyType.RequireMfa) === true,
    maxSessionDurationSeconds: typeof duration === "number" ? duration : null,
    maxAccessDurationSeconds: requiresApproval && typeof accessDuration === "number" ? accessDuration : null,
    devicePosture: resolveDevicePosture(policyMap)
  };
};
