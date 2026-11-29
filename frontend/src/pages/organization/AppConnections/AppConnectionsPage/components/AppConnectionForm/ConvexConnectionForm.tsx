import { Controller, FormProvider, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Info } from "lucide-react";
import { z } from "zod";

import {
  Field,
  FieldError,
  FieldLabel,
  Input,
  SecretInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { APP_CONNECTION_MAP, getAppConnectionMethodDetails } from "@app/helpers/appConnections";
import { ConvexConnectionMethod, TConvexConnection } from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";

import { AppConnectionFormFooter } from "./AppConnectionFormFooter";
import {
  genericAppConnectionFieldsSchema,
  GenericAppConnectionsFields
} from "./GenericAppConnectionFields";

type Props = {
  appConnection?: TConvexConnection;
  onSubmit: (formData: FormData) => void;
};

const rootSchema = genericAppConnectionFieldsSchema.extend({
  app: z.literal(AppConnection.Convex)
});

const formSchema = z.discriminatedUnion("method", [
  rootSchema.extend({
    method: z.literal(ConvexConnectionMethod.PersonalAccessToken),
    credentials: z.object({
      accessToken: z.string().trim().min(1, "Access Token required"),
      instanceUrl: z
        .string()
        .trim()
        .transform((value) => value || undefined)
        .refine((value) => (!value ? true : z.string().url().safeParse(value).success), {
          message: "Invalid instance URL"
        })
        .optional()
    })
  }),
  rootSchema.extend({
    method: z.literal(ConvexConnectionMethod.AdminKey),
    credentials: z.object({
      deploymentUrl: z
        .string()
        .trim()
        .min(1, "Deployment URL required")
        .url("Invalid deployment URL")
        .refine((value) => value.startsWith("https://"), "Deployment URL must use HTTPS"),
      adminKey: z.string().trim().min(1, "Admin Key required")
    })
  })
]);

type FormData = z.infer<typeof formSchema>;

export const ConvexConnectionForm = ({ appConnection, onSubmit }: Props) => {
  const isUpdate = Boolean(appConnection);

  const form = useForm<FormData>({
    resolver: zodResolver(formSchema),
    defaultValues: appConnection ?? {
      app: AppConnection.Convex,
      method: ConvexConnectionMethod.PersonalAccessToken
    }
  });

  const { handleSubmit, control, watch } = form;

  const selectedMethod = watch("method");

  return (
    <FormProvider {...form}>
      <form onSubmit={handleSubmit(onSubmit)}>
        {!isUpdate && <GenericAppConnectionsFields />}
        <Controller
          name="method"
          control={control}
          render={({ field: { value, onChange }, fieldState: { error } }) => (
            <Field className="mb-4">
              <FieldLabel htmlFor="method">
                Method
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Info />
                  </TooltipTrigger>
                  <TooltipContent className="max-w-sm">
                    The method you would like to use to connect with{" "}
                    {APP_CONNECTION_MAP[AppConnection.Convex].name}. This field cannot be changed
                    after creation.
                  </TooltipContent>
                </Tooltip>
              </FieldLabel>
              <Select disabled={isUpdate} value={value} onValueChange={(val) => onChange(val)}>
                <SelectTrigger className="w-full" isError={Boolean(error)}>
                  <SelectValue placeholder="Select a method..." />
                </SelectTrigger>
                <SelectContent position="popper">
                  {Object.values(ConvexConnectionMethod).map((method) => {
                    return (
                      <SelectItem value={method} key={method}>
                        {getAppConnectionMethodDetails(method).name}{" "}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
              <FieldError errors={[error]} />
            </Field>
          )}
        />
        {selectedMethod === ConvexConnectionMethod.AdminKey ? (
          <>
            <Controller
              name="credentials.deploymentUrl"
              control={control}
              shouldUnregister
              render={({ field, fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel htmlFor="deployment-url">
                    Deployment URL
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Info />
                      </TooltipTrigger>
                      <TooltipContent className="max-w-sm">
                        The URL of your self-hosted Convex backend, the one the Convex CLI reads
                        from CONVEX_SELF_HOSTED_URL.
                      </TooltipContent>
                    </Tooltip>
                  </FieldLabel>
                  <Input
                    id="deployment-url"
                    {...field}
                    placeholder="https://convex.example.com"
                    isError={Boolean(error?.message)}
                  />
                  <FieldError errors={[error]} />
                </Field>
              )}
            />
            <Controller
              name="credentials.adminKey"
              control={control}
              shouldUnregister
              render={({ field: { value, onChange }, fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel htmlFor="admin-key">Admin Key</FieldLabel>
                  <SecretInput
                    aria-describedby={error ? "admin-key-error" : undefined}
                    id="admin-key"
                    isError={Boolean(error)}
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                  />
                  <FieldError id="admin-key-error" errors={[error]} />
                </Field>
              )}
            />
          </>
        ) : (
          <>
            <Controller
              name="credentials.accessToken"
              control={control}
              shouldUnregister
              render={({ field: { value, onChange }, fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel htmlFor="access-token">Access Token</FieldLabel>
                  <SecretInput
                    aria-describedby={error ? "access-token-error" : undefined}
                    id="access-token"
                    isError={Boolean(error)}
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                  />
                  <FieldError id="access-token-error" errors={[error]} />
                </Field>
              )}
            />
            <Controller
              name="credentials.instanceUrl"
              control={control}
              shouldUnregister
              render={({ field, fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel htmlFor="instance-url">
                    Instance URL <span className="text-muted">(optional)</span>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Info />
                      </TooltipTrigger>
                      <TooltipContent className="max-w-sm">
                        Will default to https://api.convex.dev if not specified.
                      </TooltipContent>
                    </Tooltip>
                  </FieldLabel>
                  <Input
                    id="instance-url"
                    {...field}
                    placeholder="https://api.convex.dev"
                    isError={Boolean(error?.message)}
                  />
                  <FieldError errors={[error]} />
                </Field>
              )}
            />
          </>
        )}
        <AppConnectionFormFooter
          submitLabel={isUpdate ? "Update Credentials" : "Connect to Convex"}
        />
      </form>
    </FormProvider>
  );
};
