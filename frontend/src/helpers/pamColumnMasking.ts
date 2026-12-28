import { PamAccountType, PamColumnMaskingMode, PamOutputMaskingPreset } from "@app/hooks/api/pam";

export type TColumnRuleShape = {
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
  "Renamed columns are still masked, and so are computed values like upper(ssn) or count(*) in a query that names a table with a listed column. Views, partitioned tables and their partitions each need their own entries. Use Show only listed columns to cover those.";
const SQL_SHOW_ONLY_HELP =
  "Computed values are masked too, so some client tools show [MASKED] in their schema views.";
const MONGODB_ARRAY_HELP =
  "Leave out array positions: payments.number covers the field in every element.";

export const COLUMN_RULE_SHAPES: Partial<Record<PamAccountType, TColumnRuleShape>> = {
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
      "Renamed columns are still masked unless the new name is another column in the same table. Computed values like UPPER(ssn) or COUNT(*) are masked in a query that names a table with a listed column.",
    showOnlyHelp: `${SQL_SHOW_ONLY_HELP} A column renamed to a listed column's name in the same table is shown.`
  },
  [PamAccountType.MongoDB]: {
    noun: "field",
    format: "database.collection.field",
    segments: 3,
    exact: false,
    placeholder: "crm.customers.address.street",
    wildcardExample: "crm.orders.*",
    maskListedHelp: `Fields an aggregation renames aren't masked. Use Show only listed fields to cover those. ${MONGODB_ARRAY_HELP}`,
    showOnlyHelp: `Fields a query computes or renames are masked too, even under a listed name. ${MONGODB_ARRAY_HELP}`
  }
};

const MAX_COLUMN_RULES = 100;
const MAX_COLUMN_RULE_LENGTH = 255;

export type TColumnMasking = { mode: PamColumnMaskingMode; rules: string[] };
export type TOutputMasking = {
  presets: PamOutputMaskingPreset[];
  patterns: string;
  columns?: TColumnMasking;
};

export const parseOutputMasking = (value: unknown): TOutputMasking => {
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

// Drops an empty columns key, and the whole policy when nothing is masked.
export const cleanOutputMasking = (next: TOutputMasking): TOutputMasking | null => {
  const { columns, ...rest } = next;
  if (next.presets.length === 0 && !next.patterns.trim() && !columns) return null;
  return columns ? next : rest;
};

// The modes read the list in opposite ways, so leaving a mode starts a new list. This says what switching to
// nextMode, or turning column masking off when it's null, would clear, or returns null when nothing would be lost.
export const columnModeSwitchWarning = (
  shape: TColumnRuleShape,
  columns: TColumnMasking | undefined,
  nextMode: PamColumnMaskingMode | null
) => {
  const count = columns?.rules.length ?? 0;
  if (!columns || !count || columns.mode === nextMode) return null;
  const nouns = `${shape.noun}s`;
  const listed = `the ${count} ${count === 1 ? shape.noun : nouns} you listed`;
  if (!nextMode) return `Turning ${shape.noun} masking off clears ${listed}.`;
  return nextMode === PamColumnMaskingMode.ShowOnlyListed
    ? `Show only listed ${nouns} shows the ${nouns} you list and masks the rest, so switching clears ${listed} to mask.`
    : `Mask listed ${nouns} masks the ${nouns} you list, so switching clears ${listed} to show.`;
};

export const columnRuleError = (
  shape: TColumnRuleShape,
  rule: string,
  existing: readonly string[]
) => {
  if (existing.includes(rule)) return `'${rule}' is already listed`;
  if (existing.length >= MAX_COLUMN_RULES) return `At most ${MAX_COLUMN_RULES} rules`;
  if (rule.length > MAX_COLUMN_RULE_LENGTH) {
    return `Use at most ${MAX_COLUMN_RULE_LENGTH} characters per rule`;
  }
  const segments = rule.split(".");
  // The gateway compares names as written, so a SQL-quoted name never matches the column it means.
  if (segments.some((segment) => segment.startsWith('"') || segment.endsWith('"'))) {
    return `Write it without quotes, as ${rule.replace(/"/g, "")}`;
  }
  const fits = shape.exact ? segments.length === shape.segments : segments.length >= shape.segments;
  if (!fits || segments.some((segment) => !segment || segment.trim() !== segment)) {
    return `Use the form ${shape.format}`;
  }
  return null;
};
