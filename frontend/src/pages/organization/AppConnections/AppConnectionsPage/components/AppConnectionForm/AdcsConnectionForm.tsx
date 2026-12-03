import { Controller, DefaultValues, FormProvider, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import { Info, TriangleAlertIcon } from "lucide-react";
import { z } from "zod";

import { OrgPermissionCan } from "@app/components/permissions";
import {
  Alert,
  AlertDescription,
  Field,
  FieldDescription,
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
import { GatewayPicker } from "@app/components/v3/platform/GatewayPicker";
import { OrgPermissionSubjects } from "@app/context";
import { OrgGatewayPermissionActions } from "@app/context/OrgPermissionContext/types";
import { APP_CONNECTION_MAP, getAppConnectionMethodDetails } from "@app/helpers/appConnections";
import { AdcsConnectionMethod, TAdcsConnection } from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { GatewayCapability } from "@app/hooks/api/gateways-v2/types";
import { gatewaysQueryKeys } from "@app/hooks/api/gateways/queries";

import { AppConnectionFormFooter } from "./AppConnectionFormFooter";
import {
  genericAppConnectionFieldsSchema,
  GenericAppConnectionsFields
} from "./GenericAppConnectionFields";

type Props = {
  appConnection?: TAdcsConnection;
  onSubmit: (formData: FormData) => Promise<void>;
};

// Same rules and messages as the backend's ADCS Kerberos schema, so a bad value shows under its field.
const REALM_PATTERN = /^[A-Za-z0-9._-]+$/;
const REALM_RULE = "Realm must be a DNS domain name, such as CORP.EXAMPLE.COM";
const KDC_ADDRESS_PATTERN = /^[A-Za-z0-9._:[\]-]*$/;
const KDC_ADDRESS_RULE =
  "KDC Address must be a host name or IP address, optionally followed by a port from 1 to 65535";
const SPN_PATTERN = /^([A-Za-z0-9-]+\/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*)?$/;
const SPN_RULE = "SPN must look like host/ca01.corp.example.com, without a realm";

// A bare IPv6 address has several colons and no port; anything else ending in ":<n>" is host:port.
const hasValidKdcPort = (value: string) => {
  const bracketed = value.match(/^\[[^\]]+\](?::(.*))?$/);
  let port: string | undefined;
  if (bracketed) {
    [, port] = bracketed;
  } else if ((value.match(/:/g) ?? []).length === 1) {
    port = value.slice(value.indexOf(":") + 1);
  }
  if (port === undefined) return true;
  return /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
};

const rootSchema = genericAppConnectionFieldsSchema.extend({
  app: z.literal(AppConnection.ADCS)
});

const formSchema = z
  .discriminatedUnion("method", [
    rootSchema.extend({
      method: z.literal(AdcsConnectionMethod.UsernamePassword),
      credentials: z.object({
        host: z.string().trim().min(1, "CA Host required"),
        username: z.string().trim().min(1, "Username required"),
        password: z.string().trim().min(1, "Password required")
      })
    }),
    rootSchema.extend({
      method: z.literal(AdcsConnectionMethod.Kerberos),
      credentials: z.object({
        host: z.string().trim().min(1, "CA Host required").max(255),
        username: z
          .string()
          .trim()
          .min(1, "Username required")
          .max(255)
          .refine(
            (v) => !v.includes("\\"),
            "Enter the pre-Windows 2000 logon name without a domain, such as svc-pki."
          ),
        password: z.string().trim().min(1, "Password required").max(255),
        realm: z.string().trim().min(1, "Realm required").max(255).regex(REALM_PATTERN, REALM_RULE),
        kdcAddress: z
          .string()
          .trim()
          .max(255)
          .regex(KDC_ADDRESS_PATTERN, KDC_ADDRESS_RULE)
          .refine(hasValidKdcPort, KDC_ADDRESS_RULE)
          .optional(),
        spn: z.string().trim().max(500).regex(SPN_PATTERN, SPN_RULE).optional()
      })
    })
  ])
  .superRefine((data, ctx) => {
    if (!data.gatewayId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Gateway required",
        path: ["gatewayId"]
      });
    }
  });

type FormData = z.infer<typeof formSchema>;

const getDefaultValues = (appConnection?: TAdcsConnection): DefaultValues<FormData> => {
  if (!appConnection) {
    return {
      app: AppConnection.ADCS,
      method: AdcsConnectionMethod.UsernamePassword,
      gatewayId: null,
      gatewayPoolId: null,
      credentials: {
        host: "",
        username: "",
        password: ""
      }
    };
  }

  if (appConnection.method === AdcsConnectionMethod.Kerberos) {
    return {
      ...appConnection,
      credentials: {
        ...appConnection.credentials,
        kdcAddress: appConnection.credentials.kdcAddress ?? "",
        spn: appConnection.credentials.spn ?? ""
      }
    };
  }

  return appConnection;
};

export const AdcsConnectionForm = ({ appConnection, onSubmit }: Props) => {
  const isUpdate = Boolean(appConnection);

  const form = useForm<FormData>({
    resolver: zodResolver(formSchema),
    defaultValues: getDefaultValues(appConnection)
  });

  const { handleSubmit, control, setValue, watch } = form;

  const selectedMethod = watch("method");
  const gatewayId = watch("gatewayId");
  const gatewayPoolId = watch("gatewayPoolId");
  const caHost = watch("credentials.host");

  const isKerberos = selectedMethod === AdcsConnectionMethod.Kerberos;
  const defaultSpn = `host/${caHost?.trim().replace(/\.$/, "") || "ca01.corp.example.com"}`;

  const { data: gateways } = useQuery({
    ...gatewaysQueryKeys.list(),
    enabled: isKerberos && Boolean(gatewayId)
  });
  const selectedGateway =
    isKerberos && gatewayId && !gatewayPoolId
      ? gateways?.find((gateway) => gateway.id === gatewayId)
      : undefined;
  const isGatewayTooOldForKerberos = Boolean(
    selectedGateway && selectedGateway.capabilities?.[GatewayCapability.AdcsKerberos] !== true
  );

  const handleMethodChange = (newMethod: AdcsConnectionMethod) => {
    const currentCredentials = form.getValues("credentials");

    if (newMethod === AdcsConnectionMethod.Kerberos) {
      setValue("method", AdcsConnectionMethod.Kerberos);
      setValue("credentials", {
        host: currentCredentials.host,
        username: currentCredentials.username,
        password: currentCredentials.password,
        realm: "",
        kdcAddress: "",
        spn: ""
      });
    } else {
      setValue("method", AdcsConnectionMethod.UsernamePassword);
      setValue("credentials", {
        host: currentCredentials.host,
        username: currentCredentials.username,
        password: currentCredentials.password
      });
    }
  };

  return (
    <FormProvider {...form}>
      <form onSubmit={handleSubmit(onSubmit)}>
        {!isUpdate && <GenericAppConnectionsFields />}
        <Controller
          name="method"
          control={control}
          render={({ field: { value }, fieldState: { error } }) => (
            <Field className="mb-4">
              <FieldLabel>
                Method
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Info />
                  </TooltipTrigger>
                  <TooltipContent className="max-w-sm">
                    {`The method you would like to use to connect with ${
                      APP_CONNECTION_MAP[AppConnection.ADCS].name
                    }. This field cannot be changed after creation.`}
                  </TooltipContent>
                </Tooltip>
              </FieldLabel>
              <Select
                disabled={isUpdate}
                value={value}
                onValueChange={(val) => handleMethodChange(val as AdcsConnectionMethod)}
              >
                <SelectTrigger className="w-full" isError={Boolean(error)}>
                  <SelectValue placeholder="Select a method..." />
                </SelectTrigger>
                <SelectContent position="popper">
                  {Object.values(AdcsConnectionMethod).map((method) => {
                    return (
                      <SelectItem value={method} key={method}>
                        {getAppConnectionMethodDetails(method, AppConnection.ADCS).name}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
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
              render={({ fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel>Gateway</FieldLabel>
                  {isAllowed ? (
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
                  ) : (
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
                      <TooltipContent>
                        Restricted access. You don&apos;t have permission to attach gateways to
                        resources.
                      </TooltipContent>
                    </Tooltip>
                  )}
                  <FieldError errors={[error]} />
                  {isGatewayTooOldForKerberos && (
                    <Alert variant="warning">
                      <TriangleAlertIcon />
                      <AlertDescription>
                        This gateway is too old for Kerberos. Update it to the latest version.
                      </AlertDescription>
                    </Alert>
                  )}
                </Field>
              )}
            />
          )}
        </OrgPermissionCan>
        <Controller
          name="credentials.host"
          control={control}
          render={({ field, fieldState: { error } }) => (
            <Field className="mb-4">
              <FieldLabel htmlFor="ca-host">CA Host</FieldLabel>
              <Input
                id="ca-host"
                {...field}
                placeholder="ca01.corp.example.com"
                isError={Boolean(error?.message)}
              />
              <FieldDescription>
                {isKerberos
                  ? "The CA server's FQDN, such as ca01.corp.example.com. For an IP address or alias, also set SPN."
                  : "The address the Gateway uses to reach the CA server: an FQDN, hostname, or IP."}
              </FieldDescription>
              <FieldError errors={[error]} />
            </Field>
          )}
        />
        <div className="grid grid-cols-2 gap-2">
          <Controller
            name="credentials.username"
            control={control}
            render={({ field, fieldState: { error } }) => (
              <Field className="mb-4">
                <FieldLabel htmlFor="username">Username</FieldLabel>
                <Input
                  id="username"
                  {...field}
                  placeholder={isKerberos ? "svc-pki" : "DOMAIN\\username or user@domain.com"}
                  isError={Boolean(error?.message)}
                />
                {isKerberos && (
                  <FieldDescription>
                    The account&apos;s pre-Windows 2000 logon name, such as svc-pki.
                  </FieldDescription>
                )}
                <FieldError errors={[error]} />
              </Field>
            )}
          />
          <Controller
            name="credentials.password"
            control={control}
            render={({ field: { value, onChange }, fieldState: { error } }) => (
              <Field className="mb-4">
                <FieldLabel htmlFor="password">Password</FieldLabel>
                <SecretInput
                  aria-describedby={error ? "password-error" : undefined}
                  id="password"
                  isError={Boolean(error)}
                  value={value}
                  onChange={(e) => onChange(e.target.value)}
                />
                <FieldError id="password-error" errors={[error]} />
              </Field>
            )}
          />
        </div>
        {isKerberos && (
          <>
            <Controller
              name="credentials.realm"
              control={control}
              render={({ field, fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel htmlFor="realm">Realm</FieldLabel>
                  <Input
                    id="realm"
                    {...field}
                    value={field.value ?? ""}
                    placeholder="CORP.EXAMPLE.COM"
                    isError={Boolean(error?.message)}
                  />
                  <FieldDescription>
                    Your Active Directory domain&apos;s DNS name, such as CORP.EXAMPLE.COM. Not the
                    short name like CORP.
                  </FieldDescription>
                  <FieldError errors={[error]} />
                </Field>
              )}
            />
            <Controller
              name="credentials.kdcAddress"
              control={control}
              render={({ field, fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel htmlFor="kdc-address">
                    KDC Address <span className="text-muted">(optional)</span>
                  </FieldLabel>
                  <Input
                    id="kdc-address"
                    {...field}
                    value={field.value ?? ""}
                    placeholder="dc01.corp.example.com"
                    isError={Boolean(error?.message)}
                  />
                  <FieldDescription>
                    A domain controller to sign in through. Leave blank to find one through DNS.
                  </FieldDescription>
                  <FieldError errors={[error]} />
                </Field>
              )}
            />
            <Controller
              name="credentials.spn"
              control={control}
              render={({ field, fieldState: { error } }) => (
                <Field className="mb-4">
                  <FieldLabel htmlFor="spn">
                    SPN <span className="text-muted">(optional)</span>
                  </FieldLabel>
                  <Input
                    id="spn"
                    {...field}
                    value={field.value ?? ""}
                    placeholder={defaultSpn}
                    isError={Boolean(error?.message)}
                  />
                  <FieldDescription>Leave blank to use {defaultSpn}.</FieldDescription>
                  <FieldError errors={[error]} />
                </Field>
              )}
            />
          </>
        )}
        <AppConnectionFormFooter
          submitLabel={isUpdate ? "Update Credentials" : "Connect to ADCS"}
        />
      </form>
    </FormProvider>
  );
};
