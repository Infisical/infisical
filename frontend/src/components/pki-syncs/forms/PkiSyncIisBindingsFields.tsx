import { ReactNode } from "react";
import { Controller, useFieldArray, useFormContext } from "react-hook-form";
import { Plus, Trash2 } from "lucide-react";

import {
  Button,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  Toggle
} from "@app/components/v3";

import { TPkiSyncForm } from "./schemas/pki-sync-schema";
import {
  EMPTY_IIS_BINDING_ROW,
  MAX_IIS_BINDINGS
} from "./schemas/windows-certificate-store-pki-sync-destination-schema";

const base = "syncOptions.iisBindings";

// Shown beside the IIS Bindings step in both the create and the edit form.
export const IIS_BINDINGS_STEP_HELP = {
  subtitle: "Choose the IIS bindings that should serve this certificate.",
  rightDescription:
    "On each renewal, Infisical switches every binding listed here to the new certificate, checks each one serves it, then deletes the old certificate. If a binding doesn't serve it, every binding goes back to the old certificate.\n\nA sync with bindings holds one certificate. Leave this empty if IIS doesn't use the certificate, for example for Remote Desktop or SQL Server."
};

export const PkiSyncIisBindingsFields = () => {
  const { control } = useFormContext<TPkiSyncForm>();
  const { fields, append, remove } = useFieldArray({ control, name: base as never });

  const textField = (
    index: number,
    key: string,
    label: ReactNode,
    placeholder: string,
    cls: string,
    description?: string
  ) => (
    <Controller
      control={control}
      name={`${base}.${index}.${key}` as never}
      render={({ field, fieldState: { error } }) => (
        <Field className={`mb-0 ${cls}`}>
          <FieldLabel>{label}</FieldLabel>
          <Input
            {...field}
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
                <>
                  Hostname <span className="text-muted">(optional)</span>
                </>,
                "www.example.com",
                "flex-1",
                "Leave empty to answer requests for any hostname on this IP address and port. SNI needs a hostname."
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
                        onCheckedChange={onChange}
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
      </div>
    </Field>
  );
};
