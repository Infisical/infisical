import { Controller, FormProvider, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import { Field, FieldDescription, FieldError, FieldLabel, SecretInput } from "@app/components/v3";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  TZeroSslConnection,
  ZeroSslConnectionMethod
} from "@app/hooks/api/appConnections/types/zerossl-connection";
import { zeroSslConnectionFormSchema as formSchema } from "@app/lib/schemas/app-connections";

import { AppConnectionFormFooter } from "./AppConnectionFormFooter";
import { GenericAppConnectionsFields } from "./GenericAppConnectionFields";

type Props = {
  appConnection?: TZeroSslConnection;
  onSubmit: (formData: FormData) => void;
};

type FormData = z.infer<typeof formSchema>;

export const ZeroSslConnectionForm = ({ appConnection, onSubmit }: Props) => {
  const isUpdate = Boolean(appConnection);

  const form = useForm<FormData>({
    resolver: zodResolver(formSchema),
    defaultValues: appConnection ?? {
      app: AppConnection.ZeroSSL,
      method: ZeroSslConnectionMethod.ApiKey,
      credentials: { apiKey: "" }
    }
  });

  const { handleSubmit, control } = form;

  return (
    <FormProvider {...form}>
      <form onSubmit={handleSubmit(onSubmit)}>
        {!isUpdate && <GenericAppConnectionsFields />}
        <Controller
          name="credentials.apiKey"
          control={control}
          render={({ field, fieldState: { error } }) => (
            <Field className="mb-4">
              <FieldLabel htmlFor="zerossl-api-key">
                API Access Key <span className="text-danger">*</span>
              </FieldLabel>
              <SecretInput
                {...field}
                id="zerossl-api-key"
                value={field.value}
                onChange={(e) => field.onChange(e.target.value)}
                placeholder="Enter ZeroSSL API access key"
                isError={Boolean(error)}
              />
              <FieldDescription>
                Find your API Access Key under Developer in your ZeroSSL dashboard.
              </FieldDescription>
              <FieldError errors={[error]} />
            </Field>
          )}
        />
        <AppConnectionFormFooter
          submitLabel={isUpdate ? "Update Credentials" : "Connect to ZeroSSL"}
        />
      </form>
    </FormProvider>
  );
};
