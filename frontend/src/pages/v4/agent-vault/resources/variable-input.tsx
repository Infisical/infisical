import { type ReactNode } from "react";
import { Code } from "@infisical/cipher/ui/code";
import { SecretInput } from "@infisical/cipher/ui/secret-input";
import { TooltipText } from "@infisical/cipher/ui/tooltip";

import { UNCHANGED_SECRET } from "@app/components/agent-vault/service-sheet/serviceSchema";
import { toVariableReference } from "@app/helpers/agentVaultVariables";

export const StoredVariableKeys = ({ intro, keys }: { intro: string; keys: string[] }) => {
  const [first, ...rest] = keys;
  if (!first) return null;
  return (
    <>
      {intro} <Code>{toVariableReference(first)}</Code>
      {rest.length > 0 && (
        <>
          {" "}
          <TooltipText content={rest.map(toVariableReference).join(", ")}>
            {`+${rest.length} more`}
          </TooltipText>
        </>
      )}
    </>
  );
};

// A stored secret is never sent back, so an empty field keeps it.
export const StoredSecretInput = ({
  label,
  value,
  hasStored,
  invalid,
  placeholder,
  multiline,
  trailing,
  onChange
}: {
  label: string;
  value: string | undefined;
  hasStored: boolean;
  invalid: boolean;
  placeholder?: string;
  multiline?: boolean;
  trailing?: ReactNode;
  onChange: (value: string) => void;
}) => (
  <SecretInput
    aria-label={label}
    multiline={multiline}
    placeholder={hasStored ? "Leave blank to keep the current value" : placeholder}
    value={value === UNCHANGED_SECRET ? "" : (value ?? "")}
    invalid={invalid}
    trailing={trailing}
    onChange={(next) => onChange(next === "" && hasStored ? UNCHANGED_SECRET : next)}
    // The field unmasks on focus, which drops the select-all a browser gives a field reached with Tab, so
    // typing would append to a prefilled value instead of replacing it.
    onFocus={(event) => {
      const field = event.currentTarget;
      requestAnimationFrame(() => field.select());
    }}
  />
);
