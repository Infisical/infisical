import { ReactNode } from "react";
import { Controller, FieldPath, useFieldArray, useFormContext, useWatch } from "react-hook-form";
import { Info, Plus, Trash2 } from "lucide-react";

import {
  Alert,
  AlertDescription,
  Button,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  Toggle
} from "@app/components/v3";

import {
  iisBindingKey,
  isSavedRowRemoved,
  REMOVED_IIS_BINDING_NOTICE
} from "./pki-sync-saved-rows";
import { TPkiSyncForm } from "./schemas/pki-sync-schema";
import {
  EMPTY_IIS_BINDING_ROW,
  MAX_IIS_BINDINGS
} from "./schemas/windows-certificate-store-pki-sync-destination-schema";

const base = "syncOptions.iisBindings";

type TBindingRow = {
  siteName?: string;
  ipAddress?: string;
  port?: number | string;
  hostname?: string;
  sni?: boolean;
};

export const PkiSyncIisBindingsFields = () => {
  const { control, trigger, formState } = useFormContext<TPkiSyncForm>();
  const { fields, append, remove } = useFieldArray({ control, name: base as never });
  const bindings = useWatch({ control, name: base as never }) as TBindingRow[] | undefined;
  const isSavedBindingRemoved = isSavedRowRemoved(
    (formState.defaultValues?.syncOptions as { iisBindings?: TBindingRow[] } | undefined)
      ?.iisBindings,
    bindings,
    iisBindingKey
  );
  const isSniOn = (index: number) => Boolean(bindings?.[index]?.sni);

  // The form validates on Next or Save only, and the edit form's Next doesn't validate, so a hostname that SNI makes
  // required is checked as soon as either field changes.
  const checkHostname = (index: number) =>
    trigger(`${base}.${index}.hostname` as FieldPath<TPkiSyncForm>);

  const textField = (
    index: number,
    key: string,
    label: ReactNode,
    placeholder: string,
    cls: string,
    description?: string,
    afterChange?: () => void
  ) => (
    <Controller
      control={control}
      name={`${base}.${index}.${key}` as never}
      render={({ field, fieldState: { error } }) => (
        <Field className={`mb-0 ${cls}`}>
          <FieldLabel>{label}</FieldLabel>
          <Input
            {...field}
            onChange={(event) => {
              field.onChange(event);
              afterChange?.();
            }}
            value={(field.value as string | number | undefined) ?? ""}
            placeholder={placeholder}
            isError={Boolean(error)}
          />
          {description && <FieldDescription>{description}</FieldDescription>}
          <FieldError errors={[error]} />
        </Field>
      )}
    />
  );

  return (
    <Field className="mb-4">
      <div className="flex flex-col gap-2">
        {fields.map((bindingField, index) => (
          <div
            key={bindingField.id}
            className="flex flex-col gap-2 rounded-md border border-border p-3"
          >
            <div className="flex items-start gap-2">
              {textField(index, "siteName", "Site", "Default Web Site", "flex-1")}
              {textField(
                index,
                "hostname",
                isSniOn(index) ? (
                  "Hostname"
                ) : (
                  <>
                    Hostname <span className="text-muted">(optional)</span>
                  </>
                ),
                "www.example.com",
                "flex-1",
                "Leave empty to answer requests for any hostname on this IP address and port. SNI needs a hostname.",
                () => {
                  if (isSniOn(index)) checkHostname(index);
                }
              )}
            </div>
            <div className="flex items-start gap-2">
              {textField(index, "ipAddress", "IP Address", "*", "flex-1")}
              {textField(index, "port", "Port", "443", "w-24")}
              <Controller
                control={control}
                name={`${base}.${index}.sni` as never}
                render={({ field: { value, onChange } }) => (
                  <Field className="mb-0 w-16">
                    <FieldLabel>SNI</FieldLabel>
                    <div className="flex h-9 items-center">
                      <Toggle
                        id={`iis-binding-sni-${index}`}
                        variant="project"
                        checked={Boolean(value)}
                        onCheckedChange={(checked) => {
                          onChange(checked);
                          checkHostname(index);
                        }}
                      />
                    </div>
                  </Field>
                )}
              />
              <Field className="mb-0 w-auto">
                <FieldLabel aria-hidden className="invisible">
                  Remove
                </FieldLabel>
                <div className="flex h-9 items-center">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label="Remove binding"
                    onClick={() => remove(index)}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </Field>
            </div>
          </div>
        ))}
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            isDisabled={fields.length >= MAX_IIS_BINDINGS}
            onClick={() => append({ ...EMPTY_IIS_BINDING_ROW })}
          >
            <Plus className="size-4" /> Add Binding
          </Button>
        </div>
        <FieldDescription>Up to {MAX_IIS_BINDINGS} bindings.</FieldDescription>
        {isSavedBindingRemoved && (
          <Alert variant="info">
            <Info />
            <AlertDescription>{REMOVED_IIS_BINDING_NOTICE}</AlertDescription>
          </Alert>
        )}
      </div>
    </Field>
  );
};
