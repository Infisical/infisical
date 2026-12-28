import { Controller, type Path, useFieldArray, useFormContext } from "react-hook-form";
import { Button } from "@infisical/cipher/ui/button";
import { Field, FieldError } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";

import {
  consulCreateFormSchema,
  consulEditFormSchema,
  getConsulCreateDefaultValues,
  getConsulCreatePayload,
  getConsulEditDefaultValues,
  getConsulEditPayload,
  type TConsulFormValues
} from "@app/components/dynamic-secrets/DynamicSecretProviderForm/providerDefinitions/consulContract";
import type { TDynamicSecretProviderField } from "@app/components/dynamic-secrets/DynamicSecretProviderForm/types";
import { DynamicSecretProviders } from "@app/hooks/api/dynamicSecret/types";

import {
  fieldError,
  ProviderFields,
  ProviderGroup,
  SslRejectUnauthorizedField,
  usernameTemplateFieldDefinition
} from "../fields";
import { defineFlowProvider, type DynamicSecretRendererProps } from "../types";

type TConsulField = TDynamicSecretProviderField<TConsulFormValues>;

const urlField: TConsulField = {
  name: "inputs.url",
  type: "text",
  label: "Consul URL",
  placeholder: "https://consul.example.com:8501",
  description: "HTTPS address of the Consul HTTP API."
};

const createTokenField: TConsulField = {
  name: "inputs.token",
  type: "secret",
  label: "Management Token",
  placeholder: "Consul ACL token",
  autoComplete: "new-password",
  description: 'Token with acl = "write". Infisical uses it to create and delete ACL tokens.'
};

const editTokenField: TConsulField = {
  name: "inputs.token",
  type: "secret",
  label: "Management Token",
  placeholder: "••••••••",
  autoComplete: "new-password",
  isOptional: true,
  description: "Leave blank to keep the current management token."
};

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
] satisfies readonly TConsulField[];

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
    ...usernameTemplateFieldDefinition,
    label: "Description Template",
    description: "Description written on each Consul ACL token."
  }
] satisfies readonly TConsulField[];

const noRenewalTtlDescription =
  "Consul deletes the token when the lease ends. Renewing the Infisical lease doesn't extend the Consul token. Consul accepts token lifetimes from 1 minute to 24 hours by default.";

const commonFields = { ttlDescription: noRenewalTtlDescription };

type RowColumn = { key: string; label: string; placeholder: string };

type RowsProps = {
  name: "inputs.policies" | "inputs.roles" | "inputs.serviceIdentities" | "inputs.nodeIdentities";
  columns: readonly RowColumn[];
  emptyRow: TConsulFormValues["inputs"][
    | "policies"
    | "roles"
    | "serviceIdentities"
    | "nodeIdentities"][number];
  itemLabel: string;
  addLabel: string;
};

function BindingRows({ name, columns, emptyRow, itemLabel, addLabel }: RowsProps) {
  const { control } = useFormContext<TConsulFormValues>();
  const rows = useFieldArray({ control, name });

  return (
    <Stack gap={12}>
      {rows.fields.map((row, index) => (
        <div key={row.id} className="flex items-end gap-3">
          <div className={columns.length > 1 ? "grid flex-1 grid-cols-2 gap-3" : "min-w-0 flex-1"}>
            {columns.map((column) => (
              <Controller
                key={column.key}
                control={control}
                name={`${name}.${index}.${column.key}` as Path<TConsulFormValues>}
                render={({ field, fieldState: { error } }) => (
                  <Field wide label={column.label} error={fieldError(error)}>
                    <Input
                      {...field}
                      value={typeof field.value === "string" ? field.value : ""}
                      placeholder={column.placeholder}
                      invalid={Boolean(error)}
                    />
                  </Field>
                )}
              />
            ))}
          </div>
          <Button
            type="button"
            variant="outline"
            size="icon"
            icon="trash"
            iconOnly
            aria-label={`Remove ${itemLabel} ${index + 1}`}
            onClick={() => rows.remove(index)}
          />
        </div>
      ))}
      <div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          icon="plus"
          onClick={() => rows.append(emptyRow)}
        >
          {addLabel}
        </Button>
      </div>
    </Stack>
  );
}

function ConsulFields({ mode }: DynamicSecretRendererProps) {
  const { formState } = useFormContext<TConsulFormValues>();
  const policiesError = formState.errors.inputs?.policies as
    | { message?: string; root?: { message?: string } }
    | undefined;
  const bindingMessage = policiesError?.message || policiesError?.root?.message;

  return (
    <>
      <ProviderGroup id="consul-connection">
        <ProviderFields fields={[urlField, mode === "edit" ? editTokenField : createTokenField]} />
      </ProviderGroup>

      <ProviderGroup
        id="consul-policies"
        surface
        title="Policies"
        description="ACL policies linked to each token. At least one policy, role, service identity, or node identity is required."
      >
        <BindingRows
          name="inputs.policies"
          columns={[{ key: "name", label: "Policy", placeholder: "read" }]}
          emptyRow={{ name: "" }}
          itemLabel="policy"
          addLabel="Add Policy"
        />
        {bindingMessage && <FieldError>{bindingMessage}</FieldError>}
      </ProviderGroup>

      <ProviderGroup
        id="consul-roles"
        surface
        title="Roles"
        description="ACL roles linked to each token."
      >
        <BindingRows
          name="inputs.roles"
          columns={[{ key: "name", label: "Role", placeholder: "db-reader" }]}
          emptyRow={{ name: "" }}
          itemLabel="role"
          addLabel="Add Role"
        />
      </ProviderGroup>

      <ProviderGroup
        id="consul-service-identities"
        surface
        title="Service Identities"
        description="Leave datacenters empty to allow the service in every datacenter."
      >
        <BindingRows
          name="inputs.serviceIdentities"
          columns={[
            { key: "serviceName", label: "Service Name", placeholder: "web" },
            { key: "datacenters", label: "Datacenters", placeholder: "dc1, dc2" }
          ]}
          emptyRow={{ serviceName: "", datacenters: "" }}
          itemLabel="service identity"
          addLabel="Add Service Identity"
        />
      </ProviderGroup>

      <ProviderGroup id="consul-node-identities" surface title="Node Identities">
        <BindingRows
          name="inputs.nodeIdentities"
          columns={[
            { key: "nodeName", label: "Node Name", placeholder: "node-1" },
            { key: "datacenter", label: "Datacenter", placeholder: "dc1" }
          ]}
          emptyRow={{ nodeName: "", datacenter: "" }}
          itemLabel="node identity"
          addLabel="Add Node Identity"
        />
      </ProviderGroup>

      <ProviderGroup id="consul-token-options" title="Token Options">
        <ProviderFields fields={tokenOptionFields} />
      </ProviderGroup>

      <ProviderGroup id="consul-advanced" presentation="collapse" title="Advanced">
        <ProviderFields fields={advancedFields} />
        <SslRejectUnauthorizedField<TConsulFormValues> />
      </ProviderGroup>
    </>
  );
}

export const consulFlowProvider = defineFlowProvider({
  provider: DynamicSecretProviders.Consul,
  label: "Consul",
  schema: consulCreateFormSchema,
  getDefaultValues: getConsulCreateDefaultValues,
  toPayload: getConsulCreatePayload,
  Renderer: ConsulFields,
  commonFields,
  submitLabel: "Submit",
  edit: {
    schema: consulEditFormSchema,
    getDefaultValues: getConsulEditDefaultValues,
    toPayload: getConsulEditPayload,
    Renderer: ConsulFields,
    commonFields,
    submitLabel: "Submit",
    successMessage: "Successfully updated dynamic secret"
  }
});
