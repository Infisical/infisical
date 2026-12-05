import { Controller, Path, useFieldArray, useFormContext } from "react-hook-form";
import { PlusIcon, Trash2Icon } from "lucide-react";

import { Button, Field, FieldError, FieldLabel, IconButton, Input } from "@app/components/v3";
import { DynamicSecretProviders } from "@app/hooks/api/dynamicSecret/types";

import { DynamicSecretProviderFields } from "../DynamicSecretProviderFields";
import { DynamicSecretProviderGroup } from "../DynamicSecretProviderGroup";
import { DEFAULT_DYNAMIC_SECRET_USERNAME_TEMPLATE } from "../schemas";
import { SslRejectUnauthorizedField } from "../shared";
import {
  defineDynamicSecretProvider,
  TDynamicSecretProviderField,
  TDynamicSecretProviderFormItem
} from "../types";
import {
  CONSUL_CUSTOM_RENDERER_REASONS,
  consulCreateFormSchema,
  consulEditFormSchema,
  getConsulCreateDefaultValues,
  getConsulCreatePayload,
  getConsulEditDefaultValues,
  getConsulEditPayload,
  TConsulFormValues
} from "./consulContract";

const getConnectionFields = (mode: "create" | "edit") =>
  [
    {
      kind: "group",
      id: "consul-connection",
      presentation: "panel",
      fields: [
        {
          name: "inputs.url",
          type: "text",
          label: "Consul URL",
          placeholder: "https://consul.example.com:8501",
          description: "HTTPS address of the Consul HTTP API."
        },
        {
          name: "inputs.token",
          type: "secret",
          label: "Management Token",
          placeholder: mode === "edit" ? "••••••••" : "Consul ACL token",
          autoComplete: "new-password",
          ...(mode === "edit"
            ? { isOptional: true, description: "Leave blank to keep the current management token." }
            : {
                description:
                  'Token with acl = "write". Infisical uses it to create and delete ACL tokens.'
              })
        }
      ]
    }
  ] satisfies readonly TDynamicSecretProviderFormItem<TConsulFormValues>[];

const tokenOptionFields = [
  {
    name: "inputs.local",
    type: "switch",
    label: "Local Token",
    description: "Keep each token in this datacenter. It isn't replicated to other datacenters."
  },
  {
    name: "inputs.namespace",
    type: "text",
    label: "Namespace",
    placeholder: "default",
    isOptional: true,
    description: "Consul Enterprise namespace. Leave this empty unless you use Consul Enterprise.",
    layout: "half"
  },
  {
    name: "inputs.partition",
    type: "text",
    label: "Admin Partition",
    placeholder: "default",
    isOptional: true,
    description:
      "Consul Enterprise admin partition. Leave this empty unless you use Consul Enterprise.",
    layout: "half"
  }
] satisfies readonly TDynamicSecretProviderField<TConsulFormValues>[];

const advancedFields = [
  {
    name: "inputs.ca",
    type: "textarea",
    label: "CA Certificate",
    placeholder: "-----BEGIN CERTIFICATE----- ...",
    isOptional: true,
    description: "PEM-encoded CA certificate used to verify the Consul server.",
    rows: 3
  },
  {
    name: "usernameTemplate",
    type: "text",
    label: "Description Template",
    placeholder: DEFAULT_DYNAMIC_SECRET_USERNAME_TEMPLATE,
    description: "Description written on each Consul ACL token."
  }
] satisfies readonly TDynamicSecretProviderField<TConsulFormValues>[];

const noRenewalTtlDescription =
  "Consul deletes the token when the lease ends. Renewing the Infisical lease doesn't extend the Consul token. Consul accepts token lifetimes from 1 minute to 24 hours by default.";

const NameRows = ({
  name,
  label,
  placeholder,
  itemLabel
}: {
  name: "inputs.policies" | "inputs.roles";
  label: string;
  placeholder: string;
  itemLabel: string;
}) => {
  const { control } = useFormContext<TConsulFormValues>();
  const rows = useFieldArray({ control, name });

  return (
    <div className="flex flex-col gap-3">
      {rows.fields.map((row, index) => {
        const fieldName = `${name}.${index}.name` as Path<TConsulFormValues>;
        const inputId = `${name}-${index}`.replaceAll(".", "-");
        return (
          <div
            key={row.id}
            className="grid grid-cols-1 items-start gap-3 sm:grid-cols-[minmax(0,1fr)_auto]"
          >
            <Controller
              control={control}
              name={fieldName}
              render={({ field, fieldState: { error } }) => (
                <Field data-invalid={Boolean(error)}>
                  <FieldLabel htmlFor={inputId}>{label}</FieldLabel>
                  <Input
                    {...field}
                    value={typeof field.value === "string" ? field.value : ""}
                    id={inputId}
                    placeholder={placeholder}
                    isError={Boolean(error)}
                  />
                  <FieldError>{error?.message}</FieldError>
                </Field>
              )}
            />
            <div className="flex flex-col gap-2">
              <FieldLabel className="pointer-events-none invisible select-none" aria-hidden>
                &nbsp;
              </FieldLabel>
              <IconButton
                type="button"
                variant="outline"
                aria-label={`Remove ${itemLabel} ${index + 1}`}
                onClick={() => rows.remove(index)}
              >
                <Trash2Icon />
              </IconButton>
            </div>
          </div>
        );
      })}
      <Button
        type="button"
        size="sm"
        className="self-start"
        onClick={() => rows.append({ name: "" })}
      >
        <PlusIcon /> Add {itemLabel}
      </Button>
    </div>
  );
};

const ConsulFields = () => {
  const { control, formState } = useFormContext<TConsulFormValues>();
  const services = useFieldArray({ control, name: "inputs.serviceIdentities" });
  const nodes = useFieldArray({ control, name: "inputs.nodeIdentities" });
  const policiesError = formState.errors.inputs?.policies as
    | { message?: string; root?: { message?: string } }
    | undefined;
  const bindingMessage = policiesError?.message || policiesError?.root?.message;

  return (
    <>
      <DynamicSecretProviderGroup
        id="consul-policies"
        presentation="panel"
        surface
        title="Policies"
        description="ACL policies linked to each token. At least one policy, role, service identity, or node identity is required."
      >
        <NameRows name="inputs.policies" label="Policy" placeholder="read" itemLabel="policy" />
        {bindingMessage ? <FieldError>{bindingMessage}</FieldError> : null}
      </DynamicSecretProviderGroup>

      <DynamicSecretProviderGroup
        id="consul-roles"
        presentation="panel"
        surface
        title="Roles"
        description="ACL roles linked to each token."
      >
        <NameRows name="inputs.roles" label="Role" placeholder="db-reader" itemLabel="role" />
      </DynamicSecretProviderGroup>

      <DynamicSecretProviderGroup
        id="consul-service-identities"
        presentation="panel"
        surface
        title="Service Identities"
        description="Leave datacenters empty to allow the service in every datacenter."
      >
        <div className="flex flex-col gap-3">
          {services.fields.map((row, index) => (
            <div
              key={row.id}
              className="grid grid-cols-1 items-start gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
            >
              <Controller
                control={control}
                name={`inputs.serviceIdentities.${index}.serviceName`}
                render={({ field, fieldState: { error } }) => (
                  <Field data-invalid={Boolean(error)}>
                    <FieldLabel htmlFor={`consul-service-name-${index}`}>Service Name</FieldLabel>
                    <Input
                      {...field}
                      id={`consul-service-name-${index}`}
                      placeholder="web"
                      isError={Boolean(error)}
                    />
                    <FieldError>{error?.message}</FieldError>
                  </Field>
                )}
              />
              <Controller
                control={control}
                name={`inputs.serviceIdentities.${index}.datacenters`}
                render={({ field, fieldState: { error } }) => (
                  <Field data-invalid={Boolean(error)}>
                    <FieldLabel htmlFor={`consul-service-datacenters-${index}`}>
                      Datacenters
                    </FieldLabel>
                    <Input
                      {...field}
                      id={`consul-service-datacenters-${index}`}
                      placeholder="dc1, dc2"
                      isError={Boolean(error)}
                    />
                    <FieldError>{error?.message}</FieldError>
                  </Field>
                )}
              />
              <div className="flex flex-col gap-2">
                <FieldLabel className="pointer-events-none invisible select-none" aria-hidden>
                  &nbsp;
                </FieldLabel>
                <IconButton
                  type="button"
                  variant="outline"
                  aria-label={`Remove service identity ${index + 1}`}
                  onClick={() => services.remove(index)}
                >
                  <Trash2Icon />
                </IconButton>
              </div>
            </div>
          ))}
          <Button
            type="button"
            size="sm"
            className="self-start"
            onClick={() => services.append({ serviceName: "", datacenters: "" })}
          >
            <PlusIcon /> Add Service Identity
          </Button>
        </div>
      </DynamicSecretProviderGroup>

      <DynamicSecretProviderGroup
        id="consul-node-identities"
        presentation="panel"
        surface
        title="Node Identities"
      >
        <div className="flex flex-col gap-3">
          {nodes.fields.map((row, index) => (
            <div
              key={row.id}
              className="grid grid-cols-1 items-start gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
            >
              <Controller
                control={control}
                name={`inputs.nodeIdentities.${index}.nodeName`}
                render={({ field, fieldState: { error } }) => (
                  <Field data-invalid={Boolean(error)}>
                    <FieldLabel htmlFor={`consul-node-name-${index}`}>Node Name</FieldLabel>
                    <Input
                      {...field}
                      id={`consul-node-name-${index}`}
                      placeholder="node-1"
                      isError={Boolean(error)}
                    />
                    <FieldError>{error?.message}</FieldError>
                  </Field>
                )}
              />
              <Controller
                control={control}
                name={`inputs.nodeIdentities.${index}.datacenter`}
                render={({ field, fieldState: { error } }) => (
                  <Field data-invalid={Boolean(error)}>
                    <FieldLabel htmlFor={`consul-node-datacenter-${index}`}>Datacenter</FieldLabel>
                    <Input
                      {...field}
                      id={`consul-node-datacenter-${index}`}
                      placeholder="dc1"
                      isError={Boolean(error)}
                    />
                    <FieldError>{error?.message}</FieldError>
                  </Field>
                )}
              />
              <div className="flex flex-col gap-2">
                <FieldLabel className="pointer-events-none invisible select-none" aria-hidden>
                  &nbsp;
                </FieldLabel>
                <IconButton
                  type="button"
                  variant="outline"
                  aria-label={`Remove node identity ${index + 1}`}
                  onClick={() => nodes.remove(index)}
                >
                  <Trash2Icon />
                </IconButton>
              </div>
            </div>
          ))}
          <Button
            type="button"
            size="sm"
            className="self-start"
            onClick={() => nodes.append({ nodeName: "", datacenter: "" })}
          >
            <PlusIcon /> Add Node Identity
          </Button>
        </div>
      </DynamicSecretProviderGroup>

      <DynamicSecretProviderGroup
        id="consul-token-options"
        presentation="panel"
        title="Token Options"
      >
        <DynamicSecretProviderFields fields={tokenOptionFields} />
      </DynamicSecretProviderGroup>

      <DynamicSecretProviderGroup id="consul-advanced" presentation="collapse" title="Advanced">
        <DynamicSecretProviderFields fields={advancedFields} />
        <SslRejectUnauthorizedField />
      </DynamicSecretProviderGroup>
    </>
  );
};

export const consulDynamicSecretProvider = defineDynamicSecretProvider({
  provider: DynamicSecretProviders.Consul,
  label: "Consul",
  customRenderer: {
    reasons: CONSUL_CUSTOM_RENDERER_REASONS,
    Component: ConsulFields
  },
  create: {
    schema: consulCreateFormSchema,
    getDefaultValues: getConsulCreateDefaultValues,
    toPayload: getConsulCreatePayload,
    fields: getConnectionFields("create"),
    commonFields: { ttlDescription: noRenewalTtlDescription },
    submitLabel: "Submit"
  },
  edit: {
    schema: consulEditFormSchema,
    getDefaultValues: getConsulEditDefaultValues,
    toPayload: getConsulEditPayload,
    fields: getConnectionFields("edit"),
    commonFields: { ttlDescription: noRenewalTtlDescription },
    submitLabel: "Submit",
    successMessage: "Successfully updated dynamic secret"
  }
});
