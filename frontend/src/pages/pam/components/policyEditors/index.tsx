import { ComponentType } from "react";

import { PamAccountType, PamPolicyType } from "@app/hooks/api/pam";

import { BooleanPolicyEditor } from "./BooleanPolicyEditor";
import { DevicePosturePolicyEditor } from "./DevicePosturePolicyEditor";
import { DurationPolicyEditor } from "./DurationPolicyEditor";
import { OutputMaskingPolicyEditor } from "./OutputMaskingPolicyEditor";
import { TextAreaPolicyEditor } from "./TextAreaPolicyEditor";
import { PolicyEditorProps } from "./types";

const DEFAULT_PATTERN_PLACEHOLDER =
  "rm\\s+-rf.*\npassword\\s*=\\s*\\S+\n\\b\\d{3}-\\d{2}-\\d{4}\\b";

const SQL_PATTERN_PLACEHOLDER = "^\\s*drop\\b\n\\btruncate\\b\n^\\s*grant\\b";

const COMMAND_BLOCKING_PLACEHOLDERS: Partial<Record<PamAccountType, string>> = {
  [PamAccountType.Snowflake]: SQL_PATTERN_PLACEHOLDER,
  [PamAccountType.ClickHouse]: SQL_PATTERN_PLACEHOLDER
};

const CommandBlockingEditor = ({ accountType, ...props }: PolicyEditorProps) => (
  <TextAreaPolicyEditor
    {...props}
    accountType={accountType}
    placeholder={COMMAND_BLOCKING_PLACEHOLDERS[accountType] ?? DEFAULT_PATTERN_PLACEHOLDER}
  />
);

const MaxAccessDurationEditor = (props: PolicyEditorProps) => (
  <DurationPolicyEditor {...props} placeholder="e.g. 3600 (defaults to 7 days if empty)" />
);

const MaxRowsReturnedEditor = (props: PolicyEditorProps) => (
  <DurationPolicyEditor {...props} placeholder="e.g. 1000 (no limit if empty)" />
);

export const POLICY_EDITORS: Partial<Record<PamPolicyType, ComponentType<PolicyEditorProps>>> = {
  [PamPolicyType.RequiresApproval]: BooleanPolicyEditor,
  [PamPolicyType.AllowAutoApproval]: BooleanPolicyEditor,
  [PamPolicyType.AllowBreakGlass]: BooleanPolicyEditor,
  [PamPolicyType.RequireMfa]: BooleanPolicyEditor,
  [PamPolicyType.RequireReason]: BooleanPolicyEditor,
  [PamPolicyType.MaxSessionDuration]: DurationPolicyEditor,
  [PamPolicyType.MaxAccessDuration]: MaxAccessDurationEditor,
  [PamPolicyType.CommandBlocking]: CommandBlockingEditor,
  [PamPolicyType.OutputMasking]: OutputMaskingPolicyEditor,
  [PamPolicyType.MaxRowsReturned]: MaxRowsReturnedEditor,
  [PamPolicyType.DevicePosture]: DevicePosturePolicyEditor
};

export type { PolicyEditorProps } from "./types";
