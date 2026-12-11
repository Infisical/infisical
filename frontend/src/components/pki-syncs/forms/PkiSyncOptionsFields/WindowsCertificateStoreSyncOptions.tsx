import { Controller, useFieldArray, useFormContext, useWatch } from "react-hook-form";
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
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";

import {
  isSavedRowRemoved,
  privateKeyAccountKey,
  REMOVED_KEY_ACCOUNT_NOTICE
} from "../pki-sync-saved-rows";
import { TPkiSyncForm } from "../schemas/pki-sync-schema";
import {
  EMPTY_PRIVATE_KEY_ACCESS_ROW,
  MAX_PRIVATE_KEY_ACCESS_ACCOUNTS
} from "../schemas/windows-certificate-store-pki-sync-destination-schema";
import { SyncSwitchField } from "./SyncSwitchField";

export const WindowsCertificateStoreSyncOptions = () => {
  const { control, formState } = useFormContext<TPkiSyncForm>();
  const { fields, append, remove } = useFieldArray({
    control,
    name: "syncOptions.privateKeyAccess" as never
  });
  const accounts = useWatch({
    control,
    name: "syncOptions.privateKeyAccess" as never
  }) as { identity?: string }[] | undefined;
  const isSavedAccountRemoved = isSavedRowRemoved(
    (
      formState.defaultValues?.syncOptions as
        | { privateKeyAccess?: { identity?: string }[] }
        | undefined
    )?.privateKeyAccess,
    accounts,
    privateKeyAccountKey
  );

  return (
    <>
      <SyncSwitchField
        name={"syncOptions.allowPrivateKeyExport" as never}
        id="allow-private-key-export"
        label="Allow private key export"
        description="When disabled, the private key is imported as non-exportable, so it cannot be copied off the server from the certificate store. A change applies from the next certificate the sync installs."
      />
      <Field className="mb-4">
        <FieldLabel>
          Private key access <span className="text-muted">(optional)</span>
          <Tooltip>
            <TooltipTrigger asChild>
              <Info />
            </TooltipTrigger>
            <TooltipContent className="max-w-sm">
              Windows users or groups given Read access to the private key, such as the account a
              service or IIS application pool runs as. A renewal has a new key, so access is granted
              again on every sync.
            </TooltipContent>
          </Tooltip>
        </FieldLabel>
        <div className="flex flex-col gap-2">
          {fields.map((ruleField, index) => (
            <div key={ruleField.id} className="flex items-start gap-2">
              <Controller
                control={control}
                name={`syncOptions.privateKeyAccess.${index}.identity` as never}
                render={({ field, fieldState: { error } }) => (
                  <Field className="mb-0 flex-1">
                    <Input
                      {...field}
                      value={(field.value as string) ?? ""}
                      placeholder="DOMAIN\svc-account"
                      isError={Boolean(error)}
                    />
                    <FieldError errors={[error]} />
                  </Field>
                )}
              />
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Remove account"
                className="mt-1"
                onClick={() => remove(index)}
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          ))}
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              isDisabled={fields.length >= MAX_PRIVATE_KEY_ACCESS_ACCOUNTS}
              onClick={() => append(EMPTY_PRIVATE_KEY_ACCESS_ROW)}
            >
              <Plus className="size-4" /> Add Account
            </Button>
          </div>
          <FieldDescription>Up to {MAX_PRIVATE_KEY_ACCESS_ACCOUNTS} accounts.</FieldDescription>
          {isSavedAccountRemoved && (
            <Alert variant="info">
              <Info />
              <AlertDescription>{REMOVED_KEY_ACCOUNT_NOTICE}</AlertDescription>
            </Alert>
          )}
        </div>
      </Field>
    </>
  );
};
