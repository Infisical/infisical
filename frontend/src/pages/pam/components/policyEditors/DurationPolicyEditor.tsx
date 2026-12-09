import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input
} from "@app/components/v3";
import { policyNumberError } from "@app/helpers/pamPolicies";

import { PolicyEditorProps } from "./types";

export const DurationPolicyEditor = ({
  label,
  description,
  value,
  onChange,
  placeholder = "e.g. 3600 (defaults to 1 hour if empty)"
}: PolicyEditorProps & { placeholder?: string }) => {
  const error = policyNumberError(value);
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <FieldContent>
        <Input
          type="number"
          isError={Boolean(error)}
          placeholder={placeholder}
          value={typeof value === "number" ? value : ""}
          onChange={(e) => {
            const parsed = Number(e.target.value);
            onChange(e.target.value === "" || Number.isNaN(parsed) ? null : parsed);
          }}
          onWheel={(e) => e.currentTarget.blur()}
        />
        {error && <FieldError>{error}</FieldError>}
        <FieldDescription>{description}</FieldDescription>
      </FieldContent>
    </Field>
  );
};
