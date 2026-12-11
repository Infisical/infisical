import { Controller, useFormContext } from "react-hook-form";

import {
  Checkbox,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  TagsInput
} from "@app/components/v3";
import {
  maskingJsonKeyError,
  maskingPatternError,
  RESPONSE_MASKING_PRESET_LABELS,
  RESPONSE_MASKING_PRESETS
} from "@app/helpers/agentVaultResponseMasking";

import { TServiceForm } from "./serviceSchema";

// A pattern often holds commas and spaces, as in \d{1,3}, so only Enter or a pasted line break adds one.
const NO_SEPARATORS: string[] = [];
const LINE_BREAK = /[\n\r]/;
const COMMA = [","];
const COMMA_OR_LINE_BREAK = /[\n\r,]/;

export const MaskingFields = () => {
  const { control, trigger, clearErrors } = useFormContext<TServiceForm>();

  return (
    <div className="flex flex-col gap-5">
      <Controller
        control={control}
        name="maskPresets"
        render={({ field }) => (
          <Field>
            <FieldLabel>Common Values</FieldLabel>
            <FieldContent>
              <div role="group" aria-label="Common values" className="flex flex-col gap-2">
                {RESPONSE_MASKING_PRESETS.map((preset) => (
                  <Field key={preset} orientation="horizontal" className="w-auto">
                    <Checkbox
                      id={`mask-preset-${preset}`}
                      isChecked={field.value.includes(preset)}
                      onCheckedChange={(checked) =>
                        field.onChange(
                          RESPONSE_MASKING_PRESETS.filter((candidate) =>
                            candidate === preset
                              ? checked === true
                              : field.value.includes(candidate)
                          )
                        )
                      }
                    />
                    <FieldLabel htmlFor={`mask-preset-${preset}`}>
                      {RESPONSE_MASKING_PRESET_LABELS[preset]}
                    </FieldLabel>
                  </Field>
                ))}
              </div>
            </FieldContent>
          </Field>
        )}
      />

      <Controller
        control={control}
        name="maskPatterns"
        render={({ field, fieldState }) => (
          <Field>
            <FieldLabel>Patterns</FieldLabel>
            <FieldContent>
              <Controller
                control={control}
                name="maskPatternDraft"
                render={({ field: draft }) => (
                  <TagsInput
                    value={field.value}
                    onValueChange={field.onChange}
                    inputValue={draft.value}
                    onInputValueChange={(next) => {
                      draft.onChange(next);
                      if (fieldState.error) clearErrors("maskPatterns");
                    }}
                    separators={NO_SEPARATORS}
                    pasteDelimiter={LINE_BREAK}
                    validateTag={maskingPatternError}
                    onValidationError={(reason) =>
                      reason ? trigger("maskPatterns") : clearErrors("maskPatterns")
                    }
                    isError={Boolean(fieldState.error)}
                    aria-label="Masking patterns"
                    placeholder="SN-\d{6}"
                    className="font-mono"
                  />
                )}
              />
              <FieldDescription>
                Regular expressions in RE2 syntax. Press Enter to add each one. Every match is
                replaced.
              </FieldDescription>
              <FieldError
                errors={Array.isArray(fieldState.error) ? fieldState.error : [fieldState.error]}
              />
            </FieldContent>
          </Field>
        )}
      />

      <Controller
        control={control}
        name="maskJsonKeys"
        render={({ field, fieldState }) => (
          <Field>
            <FieldLabel>JSON Keys</FieldLabel>
            <FieldContent>
              <Controller
                control={control}
                name="maskJsonKeyDraft"
                render={({ field: draft }) => (
                  <TagsInput
                    value={field.value}
                    onValueChange={field.onChange}
                    inputValue={draft.value}
                    onInputValueChange={(next) => {
                      draft.onChange(next);
                      if (fieldState.error) clearErrors("maskJsonKeys");
                    }}
                    separators={COMMA}
                    pasteDelimiter={COMMA_OR_LINE_BREAK}
                    validateTag={maskingJsonKeyError}
                    onValidationError={(reason) =>
                      reason ? trigger("maskJsonKeys") : clearErrors("maskJsonKeys")
                    }
                    isError={Boolean(fieldState.error)}
                    aria-label="Masked JSON keys"
                    placeholder="serialNumber"
                  />
                )}
              />
              <FieldDescription>
                The whole value of each key is replaced, at any depth and in any case.
              </FieldDescription>
              <FieldError
                errors={Array.isArray(fieldState.error) ? fieldState.error : [fieldState.error]}
              />
            </FieldContent>
          </Field>
        )}
      />
    </div>
  );
};
