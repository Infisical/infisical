import { useState } from "react";

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Combobox,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TagsInput,
  TextArea
} from "@app/components/v3";
import { PamAccountType, PamColumnMaskingMode, PamOutputMaskingPreset } from "@app/hooks/api/pam";

import { PolicyEditorProps } from "./types";

const PRESETS: { key: PamOutputMaskingPreset; label: string; example: string }[] = [
  {
    key: PamOutputMaskingPreset.AccountCredentials,
    label: "Account Credentials",
    example: "password, keys, tokens"
  },
  { key: PamOutputMaskingPreset.Email, label: "Email Addresses", example: "jane@acme.com" },
  { key: PamOutputMaskingPreset.PhoneNumber, label: "Phone Numbers", example: "(555) 123-4567" },
  { key: PamOutputMaskingPreset.Ssn, label: "Social Security Numbers", example: "123-45-6789" },
  {
    key: PamOutputMaskingPreset.CreditCard,
    label: "Credit Card Numbers",
    example: "4111 1111 1111 1111"
  },
  { key: PamOutputMaskingPreset.IpAddress, label: "IPv4 Addresses", example: "192.168.1.10" },
  { key: PamOutputMaskingPreset.Jwt, label: "JSON Web Tokens", example: "eyJhbGciOiJIUzI1NiJ9…" },
  {
    key: PamOutputMaskingPreset.ConnectionString,
    label: "Connection String Passwords",
    example: "passwords in URLs"
  }
];

type TColumnRuleShape = {
  noun: "column" | "field";
  format: string;
  segments: number;
  exact: boolean;
  placeholder: string;
  wildcardExample: string;
  maskListedHelp: string;
  showOnlyHelp: string;
};

const SQL_MASK_LISTED_HELP =
  "Renamed columns are still masked, but computed values like upper(ssn) aren't. Use Show only listed columns to cover those.";
const SQL_SHOW_ONLY_HELP =
  "Computed values are masked too, so some client tools show [MASKED] in their schema views.";

const COLUMN_RULE_SHAPES: Partial<Record<PamAccountType, TColumnRuleShape>> = {
  [PamAccountType.Postgres]: {
    noun: "column",
    format: "schema.table.column",
    segments: 3,
    exact: true,
    placeholder: "public.users.ssn",
    wildcardExample: "*.*.password_*",
    maskListedHelp: SQL_MASK_LISTED_HELP,
    showOnlyHelp: SQL_SHOW_ONLY_HELP
  },
  [PamAccountType.Snowflake]: {
    noun: "column",
    format: "database.schema.table.column",
    segments: 4,
    exact: true,
    placeholder: "ANALYTICS.PUBLIC.USERS.SSN",
    wildcardExample: "*.*.*.PASSWORD_*",
    maskListedHelp:
      "Renamed columns are still masked. Computed values like UPPER(ssn) are masked only when Snowflake reports which table they come from.",
    showOnlyHelp: SQL_SHOW_ONLY_HELP
  },
  [PamAccountType.MongoDB]: {
    noun: "field",
    format: "database.collection.field",
    segments: 3,
    exact: false,
    placeholder: "crm.customers.address.street",
    wildcardExample: "crm.orders.*",
    maskListedHelp:
      "Fields an aggregation renames aren't masked. Use Show only listed fields to cover those.",
    showOnlyHelp: "Fields an aggregation creates or renames are masked too."
  }
};

const MAX_COLUMN_RULES = 100;
const MAX_COLUMN_RULE_LENGTH = 255;
// Names can contain spaces and commas, so only Enter or a pasted newline ends an entry.
const RULE_SEPARATORS: string[] = [];
const RULE_PASTE_DELIMITER = /\r?\n/;

type TColumnMasking = { mode: PamColumnMaskingMode; rules: string[] };
type TOutputMasking = {
  presets: PamOutputMaskingPreset[];
  patterns: string;
  columns?: TColumnMasking;
};

const COLUMNS_OFF = "off";

const parseValue = (value: unknown): TOutputMasking => {
  const masking = (value ?? {}) as Partial<TOutputMasking>;
  const columns = masking.columns as Partial<TColumnMasking> | undefined;
  return {
    presets: Array.isArray(masking.presets) ? masking.presets : [],
    patterns: typeof masking.patterns === "string" ? masking.patterns : "",
    columns:
      columns && Object.values(PamColumnMaskingMode).includes(columns.mode as PamColumnMaskingMode)
        ? {
            mode: columns.mode as PamColumnMaskingMode,
            rules: Array.isArray(columns.rules) ? columns.rules : []
          }
        : undefined
  };
};

const ruleError = (shape: TColumnRuleShape, rule: string, existing: string[]) => {
  if (existing.includes(rule)) return `'${rule}' is already listed`;
  if (existing.length >= MAX_COLUMN_RULES) return `At most ${MAX_COLUMN_RULES} rules`;
  if (rule.length > MAX_COLUMN_RULE_LENGTH) {
    return `Use at most ${MAX_COLUMN_RULE_LENGTH} characters per rule`;
  }
  const segments = rule.split(".");
  const fits = shape.exact ? segments.length === shape.segments : segments.length >= shape.segments;
  if (!fits || segments.some((segment) => !segment || segment.trim() !== segment)) {
    return `Use the form ${shape.format}`;
  }
  return null;
};

export const OutputMaskingPolicyEditor = ({
  accountType,
  label,
  description,
  value,
  onChange
}: PolicyEditorProps) => {
  const { presets, patterns, columns } = parseValue(value);
  const shape = COLUMN_RULE_SHAPES[accountType];
  const [ruleValidationError, setRuleValidationError] = useState<string | null>(null);

  const update = (next: TOutputMasking) => {
    const hasColumns = Boolean(next.columns);
    const { columns: nextColumns, ...rest } = next;
    const cleaned = hasColumns ? next : rest;
    onChange(next.presets.length > 0 || next.patterns.trim() || nextColumns ? cleaned : null);
  };

  const nounPlural = shape?.noun === "field" ? "fields" : "columns";
  const nounTitle = shape?.noun === "field" ? "Fields" : "Columns";

  return (
    <Field>
      <FieldContent>
        <FieldTitle>{label}</FieldTitle>
        <FieldDescription>{description}</FieldDescription>
      </FieldContent>
      {shape && (
        <Field>
          <FieldLabel htmlFor="output-masking-columns-mode">{nounTitle}</FieldLabel>
          <Select
            value={columns?.mode ?? COLUMNS_OFF}
            onValueChange={(mode) =>
              update({
                presets,
                patterns,
                columns:
                  mode === COLUMNS_OFF
                    ? undefined
                    : { mode: mode as PamColumnMaskingMode, rules: columns?.rules ?? [] }
              })
            }
          >
            <SelectTrigger id="output-masking-columns-mode" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper">
              <SelectItem value={COLUMNS_OFF}>Off</SelectItem>
              <SelectItem value={PamColumnMaskingMode.MaskListed}>
                Mask listed {nounPlural}
              </SelectItem>
              <SelectItem value={PamColumnMaskingMode.ShowOnlyListed}>
                Show only listed {nounPlural}
              </SelectItem>
            </SelectContent>
          </Select>
          {columns && (
            <>
              <TagsInput
                id="output-masking-columns-rules"
                aria-label={`${nounTitle} to ${columns.mode === PamColumnMaskingMode.MaskListed ? "mask" : "show"}`}
                value={columns.rules}
                onValueChange={(rules) =>
                  update({ presets, patterns, columns: { ...columns, rules } })
                }
                validateTag={(rule, existing) => ruleError(shape, rule, existing)}
                onValidationError={setRuleValidationError}
                onInputValueChange={() => setRuleValidationError(null)}
                isError={Boolean(ruleValidationError)}
                placeholder={shape.placeholder}
                separators={RULE_SEPARATORS}
                pasteDelimiter={RULE_PASTE_DELIMITER}
              />
              {ruleValidationError ? (
                <FieldError>{ruleValidationError}</FieldError>
              ) : (
                <FieldDescription>
                  One {shape.format} per entry. Use * as a wildcard inside a name, such as{" "}
                  {shape.wildcardExample}. Matching ignores case.
                </FieldDescription>
              )}
              <FieldDescription>
                {columns.mode === PamColumnMaskingMode.MaskListed
                  ? shape.maskListedHelp
                  : shape.showOnlyHelp}
              </FieldDescription>
            </>
          )}
        </Field>
      )}
      <Field>
        <FieldLabel htmlFor="output-masking-presets">Presets</FieldLabel>
        <Combobox
          id="output-masking-presets"
          multiple
          options={PRESETS}
          value={PRESETS.filter((preset) => presets.includes(preset.key))}
          onValueChange={(options) =>
            update({ patterns, columns, presets: options.map((option) => option.key) })
          }
          getOptionValue={(option) => option.key}
          getOptionLabel={(option) => option.label}
          renderOption={(option) => (
            <div className="flex min-w-0 items-center justify-between gap-4">
              <span className="truncate">{option.label}</span>
              <span className="shrink-0 font-mono text-xs text-muted">{option.example}</span>
            </div>
          )}
          placeholder="Select presets..."
          searchAriaLabel="Search presets"
          clearAriaLabel="Clear all presets"
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="output-masking-patterns">Custom Patterns</FieldLabel>
        <TextArea
          id="output-masking-patterns"
          rows={3}
          placeholder={"acme_[a-z0-9]{24}\ninternal-vault://\\S+"}
          value={patterns}
          onChange={(e) => update({ presets, columns, patterns: e.target.value })}
        />
        <FieldDescription>
          One regex per line, masked in addition to the presets above.
        </FieldDescription>
      </Field>
      <Alert variant="warning">
        <AlertTitle>Output Masking is best effort</AlertTitle>
        <AlertDescription>
          Masking hides values from accidental exposure, such as an AI agent reading query results.
          A user who wants to see them can get around it, for example by encoding the data first or
          by filtering on a masked column.
        </AlertDescription>
      </Alert>
    </Field>
  );
};
