import { Control, Controller, ControllerRenderProps } from "react-hook-form";

import { Checkbox, Field, FieldDescription, FieldLabel } from "@app/components/v3";
import {
  isCompositeAlgorithm,
  NON_SIGNING_KEY_USAGES
} from "@app/hooks/api/certificates/constants";

type KeyUsageOption = {
  label: string;
  value: string;
};

type KeyUsageSectionProps = {
  control: Control<any>;
  title: string;
  namePrefix: string;
  options: KeyUsageOption[];
  requiredUsages: string[];
  shouldUnregister?: boolean;
  keyAlgorithm?: string | null;
};

type KeyUsageCheckboxProps = {
  field: ControllerRenderProps<any, string>;
  id: string;
  label: string;
  isRequired: boolean;
  isBlocked: boolean;
};

const KeyUsageCheckbox = ({ field, id, label, isRequired, isBlocked }: KeyUsageCheckboxProps) => (
  <div className="flex items-center gap-3">
    <Checkbox
      id={id}
      variant="project"
      isChecked={isRequired || (!isBlocked && Boolean(field.value))}
      isDisabled={isRequired || isBlocked}
      onCheckedChange={(checked) => {
        if (!isRequired) field.onChange(checked);
      }}
    />
    <label htmlFor={id} className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
      {label}
      {isRequired && <span className="text-xs text-muted">(Required)</span>}
    </label>
  </div>
);

export const KeyUsageSection = ({
  control,
  title,
  namePrefix,
  options,
  requiredUsages,
  shouldUnregister,
  keyAlgorithm
}: KeyUsageSectionProps) => {
  if (options.length === 0) return null;

  const blockedUsages =
    keyAlgorithm && isCompositeAlgorithm(keyAlgorithm)
      ? options
          .map(({ value }) => value)
          .filter(
            (value) => NON_SIGNING_KEY_USAGES.includes(value) && !requiredUsages.includes(value)
          )
      : [];

  return (
    <Field className="mb-4">
      <FieldLabel>{title}</FieldLabel>
      <div className="grid grid-cols-2 gap-3">
        {options.map(({ label, value }) => (
          <Controller
            key={value}
            control={control}
            name={`${namePrefix}.${value}` as any}
            shouldUnregister={shouldUnregister}
            render={({ field }) => (
              <KeyUsageCheckbox
                field={field}
                id={`${namePrefix}-${value}`}
                label={label}
                isRequired={requiredUsages.includes(value)}
                isBlocked={blockedUsages.includes(value)}
              />
            )}
          />
        ))}
      </div>
      {blockedUsages.length > 0 && (
        <FieldDescription>
          Composite keys can only sign, so encryption and key agreement usages aren&apos;t
          available.
        </FieldDescription>
      )}
    </Field>
  );
};
