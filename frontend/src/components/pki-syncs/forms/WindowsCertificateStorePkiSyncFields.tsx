import { Controller, useFormContext } from "react-hook-form";
import { Info } from "lucide-react";

import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { WINDOWS_CERTIFICATE_STORE_LABELS } from "@app/helpers/pkiSyncs";
import { PkiSync, WindowsCertificateStoreName } from "@app/hooks/api/pkiSyncs";

import { PkiSyncConnectionField } from "./PkiSyncConnectionField";
import { TPkiSyncForm } from "./schemas/pki-sync-schema";

export const WindowsCertificateStorePkiSyncFields = () => {
  const { control } = useFormContext<
    TPkiSyncForm & { destination: PkiSync.WindowsCertificateStore }
  >();

  return (
    <>
      <PkiSyncConnectionField />
      <Controller
        name="destinationConfig.store"
        control={control}
        render={({ field: { value, onChange }, fieldState: { error } }) => (
          <Field className="mb-4">
            <FieldLabel>
              Certificate Store
              <Tooltip>
                <TooltipTrigger asChild>
                  <Info />
                </TooltipTrigger>
                <TooltipContent className="max-w-sm">
                  The Local Machine store the certificate and its private key are imported into.
                  Personal is where most services look; Web Hosting is the store IIS provides for
                  site certificates.
                </TooltipContent>
              </Tooltip>
            </FieldLabel>
            <Select value={value ?? WindowsCertificateStoreName.My} onValueChange={onChange}>
              <SelectTrigger className="w-full" isError={Boolean(error)}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper">
                {Object.values(WindowsCertificateStoreName).map((store) => (
                  <SelectItem key={store} value={store}>
                    {WINDOWS_CERTIFICATE_STORE_LABELS[store]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>
              The connection&apos;s account must be a local administrator on the server: Windows
              only lets administrators add certificates to these stores and change IIS bindings.
            </FieldDescription>
            <FieldError errors={[error]} />
          </Field>
        )}
      />
    </>
  );
};
