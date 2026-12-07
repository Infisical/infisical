import { Controller, FormProvider, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Info } from "lucide-react";
import { z } from "zod";

import { OrgPermissionCan } from "@app/components/permissions";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  Label,
  SecretInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TextArea,
  Toggle,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { GatewayPicker } from "@app/components/v3/platform/GatewayPicker";
import { OrgPermissionSubjects } from "@app/context";
import { OrgGatewayPermissionActions } from "@app/context/OrgPermissionContext/types";
import { APP_CONNECTION_MAP, getAppConnectionMethodDetails } from "@app/helpers/appConnections";
import { KubernetesConnectionMethod, TKubernetesConnection } from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";

import { AppConnectionFormFooter } from "./AppConnectionFormFooter";
import {
  genericAppConnectionFieldsSchema,
  GenericAppConnectionsFields
} from "./GenericAppConnectionFields";

type Props = {
  appConnection?: TKubernetesConnection;
  onSubmit: (formData: FormData) => Promise<void>;
};

const CLUSTER_URL_EXAMPLE = "https://k8s.example.com:6443";

const clusterUrlSchema = z
  .string()
  .trim()
  .min(1, "Cluster URL required")
  .max(2048)
  .superRefine((value, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Cluster URL must be a valid URL, for example ${CLUSTER_URL_EXAMPLE}`
      });
      return;
    }
    if (parsed.protocol !== "https:") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Cluster URL must start with https://"
      });
      return;
    }
    if (parsed.username || parsed.password) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Cluster URL cannot contain a username or password"
      });
      return;
    }
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Cluster URL cannot contain a path or query. Enter only the API server address, for example ${CLUSTER_URL_EXAMPLE}`
      });
    }
  });

const rootSchema = genericAppConnectionFieldsSchema.extend({
  app: z.literal(AppConnection.Kubernetes)
});

const formSchema = z
  .discriminatedUnion("method", [
    rootSchema.extend({
      method: z.literal(KubernetesConnectionMethod.GatewayServiceAccount),
      credentials: z.object({})
    }),
    rootSchema.extend({
      method: z.literal(KubernetesConnectionMethod.ServiceAccountToken),
      credentials: z.object({
        url: clusterUrlSchema,
        token: z.string().trim().min(1, "Service account token required").max(8192),
        sslRejectUnauthorized: z.boolean(),
        sslCertificate: z
          .string()
          .trim()
          .max(16384)
          .refine(
            (value) => !value || value.includes("-----BEGIN CERTIFICATE-----"),
            "CA certificate must be in PEM format"
          )
          .refine(
            (value) =>
              !value ||
              value
                .split("-----BEGIN ")
                .slice(1)
                .every((block) => block.startsWith("CERTIFICATE-----")),
            "CA certificate can only contain certificates. Remove the private key or any other block from it."
          )
          .optional()
          .transform((value) => value || undefined)
      })
    })
  ])
  .superRefine((data, ctx) => {
    if (!data.gatewayId && !data.gatewayPoolId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          data.method === KubernetesConnectionMethod.GatewayServiceAccount
            ? "Select the gateway that runs inside the cluster"
            : "Select a gateway that can reach the cluster's API server",
        path: ["gatewayId"]
      });
    }
  });

type FormData = z.infer<typeof formSchema>;

const EMPTY_TOKEN_CREDENTIALS = {
  url: "",
  token: "",
  sslRejectUnauthorized: true,
  sslCertificate: ""
};

export const KubernetesConnectionForm = ({ appConnection, onSubmit }: Props) => {
  const isUpdate = Boolean(appConnection);

  const form = useForm<FormData>({
    resolver: zodResolver(formSchema),
    defaultValues: appConnection
      ? {
          ...appConnection,
          credentials:
            appConnection.method === KubernetesConnectionMethod.ServiceAccountToken
              ? { ...EMPTY_TOKEN_CREDENTIALS, ...appConnection.credentials, token: "" }
              : {}
        }
      : {
          app: AppConnection.Kubernetes,
          method: KubernetesConnectionMethod.GatewayServiceAccount,
          gatewayId: null,
          gatewayPoolId: null,
          credentials: EMPTY_TOKEN_CREDENTIALS
        }
  });

  const { handleSubmit, control, setValue, watch, clearErrors } = form;

  const method = watch("method");
  const gatewayId = watch("gatewayId");
  const gatewayPoolId = watch("gatewayPoolId");
  const usesGatewayServiceAccount = method === KubernetesConnectionMethod.GatewayServiceAccount;

  let submitLabel = "Connect to Kubernetes";
  if (isUpdate) submitLabel = usesGatewayServiceAccount ? "Update Gateway" : "Update Credentials";

  return (
    <FormProvider {...form}>
      <form onSubmit={handleSubmit(onSubmit)}>
        {!isUpdate && <GenericAppConnectionsFields />}
        <Controller
          name="method"
          control={control}
          render={({ field: { value, onChange }, fieldState: { error } }) => (
            <Field className="mb-4">
              <FieldLabel>
                Method
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Info />
                  </TooltipTrigger>
                  <TooltipContent className="max-w-sm">
                    {`The method you would like to use to connect with ${
                      APP_CONNECTION_MAP[AppConnection.Kubernetes].name
                    }. This field cannot be changed after creation.`}
                  </TooltipContent>
                </Tooltip>
              </FieldLabel>
              <Select
                disabled={isUpdate}
                value={value}
                onValueChange={(val) => {
                  onChange(val);
                  // The gateway error names the method it was raised for.
                  clearErrors("gatewayId");
                }}
              >
                <SelectTrigger className="w-full" isError={Boolean(error)}>
                  <SelectValue placeholder="Select a method..." />
                </SelectTrigger>
                <SelectContent position="popper">
                  {Object.values(KubernetesConnectionMethod).map((option) => {
                    return (
                      <SelectItem value={option} key={option}>
                        {getAppConnectionMethodDetails(option).name}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
              <FieldDescription>
                {usesGatewayServiceAccount
                  ? "Infisical authenticates as the service account of a gateway that runs inside the cluster. No credentials are stored."
                  : "Infisical authenticates with the cluster URL and the token of a service account."}
              </FieldDescription>
              <FieldError errors={[error]} />
            </Field>
          )}
        />
        <OrgPermissionCan
          I={OrgGatewayPermissionActions.AttachGateways}
          a={OrgPermissionSubjects.Gateway}
        >
          {(isAllowed) => (
            <Controller
              name="gatewayId"
              control={control}
              render={({ fieldState: { error } }) => {
                return (
                  <Field className="mb-4">
                    <FieldLabel>Gateway</FieldLabel>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <div>
                          <GatewayPicker
                            isError={Boolean(error)}
                            isRequired
                            isDisabled={!isAllowed}
                            value={{
                              gatewayId: gatewayId ?? null,
                              gatewayPoolId: gatewayPoolId ?? null
                            }}
                            onChange={({ gatewayId: newGwId, gatewayPoolId: newPoolId }) => {
                              setValue("gatewayId", newGwId, { shouldDirty: true });
                              setValue("gatewayPoolId", newPoolId, { shouldDirty: true });
                            }}
                          />
                        </div>
                      </TooltipTrigger>
                      {!isAllowed && (
                        <TooltipContent>
                          Restricted access. You don&apos;t have permission to attach gateways to
                          resources.
                        </TooltipContent>
                      )}
                    </Tooltip>
                    <FieldDescription>
                      {usesGatewayServiceAccount
                        ? "Select the gateway that runs inside the cluster. You can change it later, but this method always needs one."
                        : "Select a gateway that can reach the cluster's API server. Infisical connects to the cluster only through it."}
                    </FieldDescription>
                    <FieldError errors={[error]} />
                  </Field>
                );
              }}
            />
          )}
        </OrgPermissionCan>
        {!usesGatewayServiceAccount && (
          <>
            <Controller
              name="credentials.url"
              control={control}
              render={({ field, fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel htmlFor="cluster-url">Cluster URL</FieldLabel>
                  <Input
                    id="cluster-url"
                    {...field}
                    placeholder={CLUSTER_URL_EXAMPLE}
                    isError={Boolean(error?.message)}
                  />
                  <FieldDescription>The address of the cluster&apos;s API server.</FieldDescription>
                  <FieldError errors={[error]} />
                </Field>
              )}
            />
            <Controller
              name="credentials.token"
              control={control}
              render={({ field: { value, onChange }, fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel htmlFor="service-account-token">Service Account Token</FieldLabel>
                  <SecretInput
                    aria-describedby={error ? "service-account-token-error" : undefined}
                    id="service-account-token"
                    isError={Boolean(error)}
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                  />
                  <FieldError id="service-account-token-error" errors={[error]} />
                </Field>
              )}
            />
            <Controller
              name="credentials.sslRejectUnauthorized"
              control={control}
              render={({ field: { value, onChange }, fieldState: { error } }) => (
                <Field className="mt-2 mb-4">
                  <Field orientation="horizontal">
                    <FieldContent>
                      <Label htmlFor="ssl-reject-unauthorized">Verify TLS Certificate</Label>
                      <FieldDescription>
                        If enabled, Infisical only connects when the API server presents a valid,
                        trusted certificate.
                      </FieldDescription>
                    </FieldContent>
                    <Toggle
                      aria-invalid={Boolean(error)}
                      id="ssl-reject-unauthorized"
                      checked={value}
                      onCheckedChange={onChange}
                    />
                  </Field>
                  <FieldError errors={[error]} />
                </Field>
              )}
            />
            <Controller
              name="credentials.sslCertificate"
              control={control}
              render={({ field, fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel htmlFor="ssl-certificate">
                    CA Certificate <span className="text-muted">(optional)</span>
                  </FieldLabel>
                  <TextArea
                    id="ssl-certificate"
                    {...field}
                    value={field.value ?? ""}
                    placeholder={"-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"}
                    rows={5}
                    isError={Boolean(error?.message)}
                  />
                  <FieldDescription>
                    Paste the cluster&apos;s CA certificate if the API server&apos;s certificate is
                    issued by a private CA. Leave empty to verify against the system trust store.
                  </FieldDescription>
                  <FieldError errors={[error]} />
                </Field>
              )}
            />
          </>
        )}
        <AppConnectionFormFooter
          submitLabel={submitLabel}
          allowPristineSubmit={isUpdate && usesGatewayServiceAccount}
        />
      </form>
    </FormProvider>
  );
};
