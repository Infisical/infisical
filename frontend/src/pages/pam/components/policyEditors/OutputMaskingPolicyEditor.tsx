import { useState } from "react";

import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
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
import {
  cleanOutputMasking,
  COLUMN_RULE_SHAPES,
  columnModeSwitchWarning,
  columnRuleError,
  parseOutputMasking,
  TOutputMasking
} from "@app/helpers/pamColumnMasking";
import { PamColumnMaskingMode, PamOutputMaskingPreset } from "@app/hooks/api/pam";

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

// Names can contain spaces and commas, so only Enter or a pasted newline ends an entry.
const RULE_SEPARATORS: string[] = [];
const RULE_PASTE_DELIMITER = /\r?\n/;

const COLUMNS_OFF = "off";

export const OutputMaskingPolicyEditor = ({
  accountType,
  label,
  description,
  value,
  onChange
}: PolicyEditorProps) => {
  const { presets, patterns, columns } = parseOutputMasking(value);
  const shape = COLUMN_RULE_SHAPES[accountType];
  const [ruleValidationError, setRuleValidationError] = useState<string | null>(null);
  const [modeSwitch, setModeSwitch] = useState<{ mode: string; warning: string } | null>(null);
  const [isModeSwitchOpen, setIsModeSwitchOpen] = useState(false);

  const update = (next: TOutputMasking) => onChange(cleanOutputMasking(next));
  const toColumnMode = (mode: string) =>
    mode === COLUMNS_OFF ? null : (mode as PamColumnMaskingMode);
  const applyMode = (mode: string) => {
    const columnMode = toColumnMode(mode);
    setRuleValidationError(null);
    update({
      presets,
      patterns,
      columns: columnMode
        ? { mode: columnMode, rules: columns?.mode === columnMode ? columns.rules : [] }
        : undefined
    });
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
            onValueChange={(mode) => {
              const warning = columnModeSwitchWarning(shape, columns, toColumnMode(mode));
              if (!warning) {
                applyMode(mode);
                return;
              }
              setModeSwitch({ mode, warning });
              setIsModeSwitchOpen(true);
            }}
          >
            <SelectTrigger id="output-masking-columns-mode" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper">
              <SelectItem value={COLUMNS_OFF}>Off</SelectItem>
              <SelectItem value={PamColumnMaskingMode.ShowOnlyListed}>
                Show only listed {nounPlural} (recommended)
              </SelectItem>
              <SelectItem value={PamColumnMaskingMode.MaskListed}>
                Mask listed {nounPlural} (best effort)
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
                validateTag={(rule, existing) => columnRuleError(shape, rule, existing)}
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
      <AlertDialog open={isModeSwitchOpen} onOpenChange={setIsModeSwitchOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Clear Listed {nounTitle}?</AlertDialogTitle>
            <AlertDialogDescription>{modeSwitch?.warning}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              onClick={() => modeSwitch && applyMode(modeSwitch.mode)}
            >
              {modeSwitch?.mode === COLUMNS_OFF ? "Turn Off" : "Switch Mode"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Alert variant="warning">
        <AlertTitle>Output Masking is best effort</AlertTitle>
        <AlertDescription>
          {shape
            ? `Masking hides values from accidental exposure, such as an AI agent reading query results. A user who wants to see them can get around patterns and Mask listed ${nounPlural}, for example by encoding the data first, and can work out a masked value by filtering on its ${shape.noun}. Restrict data an account must never see with database grants.`
            : "Masking hides values from accidental exposure, such as an AI agent reading command output. A user who wants to see them can get around it, for example by encoding the data first."}
        </AlertDescription>
      </Alert>
    </Field>
  );
};
