import { useFormContext } from "react-hook-form";

import {
  cassandraCreateFormSchema,
  cassandraEditFormSchema,
  getCassandraCreateDefaultValues,
  getCassandraCreatePayload,
  getCassandraEditDefaultValues,
  getCassandraEditPayload,
  getCassandraVaultImportValues,
  type TCassandraFormValues
} from "@app/components/dynamic-secrets/DynamicSecretProviderForm/providerDefinitions/cassandraContract";
import type { TDynamicSecretProviderField } from "@app/components/dynamic-secrets/DynamicSecretProviderForm/types";
import { DynamicSecretProviders } from "@app/hooks/api/dynamicSecret/types";
import type { VaultDatabaseRole } from "@app/hooks/api/migration/types";

import {
  buildStatementFields,
  ProviderFields,
  ProviderGroup,
  SslRejectUnauthorizedField,
  StatementAccordion
} from "../fields";
import { defineFlowProvider, type DynamicSecretRendererProps } from "../types";
import { VaultRoleImport } from "../vault-role-import";

const cassandraFields = [
  {
    name: "inputs.host",
    type: "text",
    label: "Host",
    placeholder: "cassandra-1.example.com,cassandra-2.example.com",
    layout: "half"
  },
  { name: "inputs.port", type: "number", label: "Port", layout: "half" },
  {
    name: "inputs.localDataCenter",
    type: "text",
    label: "Local Data Center",
    placeholder: "datacenter1"
  },
  {
    name: "inputs.username",
    type: "text",
    label: "User",
    placeholder: "cassandra",
    layout: "half",
    autoComplete: "off"
  },
  {
    name: "inputs.password",
    type: "secret",
    label: "Password",
    placeholder: "Enter database password",
    layout: "half",
    autoComplete: "new-password"
  },
  {
    name: "inputs.keyspace",
    type: "text",
    label: "Keyspace",
    placeholder: "app_keyspace",
    isOptional: true
  },
  {
    name: "inputs.ca",
    type: "textarea",
    label: "CA (SSL)",
    placeholder: "-----BEGIN CERTIFICATE----- ...",
    isOptional: true,
    rows: 3
  }
] satisfies readonly TDynamicSecretProviderField<TCassandraFormValues>[];

const advancedFields = buildStatementFields<TCassandraFormValues>({
  renewOptional: false,
  copy: {
    creation:
      "Variables: keyspace, username, password, and expiration are dynamically provisioned.",
    revocation: "Variables: keyspace and username are dynamically provisioned.",
    renew: "Variables: keyspace, username, and expiration are dynamically provisioned."
  }
});

function CassandraFields({ mode, context }: Pick<DynamicSecretRendererProps, "mode" | "context">) {
  const { setValue } = useFormContext<TCassandraFormValues>();
  const importRole = (role: VaultDatabaseRole) => {
    const imported = getCassandraVaultImportValues(role);
    setValue("name", imported.name, { shouldDirty: true });
    if (imported.defaultTTL) setValue("defaultTTL", imported.defaultTTL, { shouldDirty: true });
    if (imported.maxTTL) setValue("maxTTL", imported.maxTTL, { shouldDirty: true });
    if (imported.inputs.host) setValue("inputs.host", imported.inputs.host, { shouldDirty: true });
    setValue("inputs.port", imported.inputs.port, { shouldDirty: true });
    if (imported.inputs.username)
      setValue("inputs.username", imported.inputs.username, { shouldDirty: true });
    if (imported.inputs.ca) setValue("inputs.ca", imported.inputs.ca, { shouldDirty: true });
    if (imported.inputs.creationStatement)
      setValue("inputs.creationStatement", imported.inputs.creationStatement, {
        shouldDirty: true
      });
    if (imported.inputs.revocationStatement)
      setValue("inputs.revocationStatement", imported.inputs.revocationStatement, {
        shouldDirty: true
      });
    if (imported.inputs.renewStatement)
      setValue("inputs.renewStatement", imported.inputs.renewStatement, { shouldDirty: true });
  };
  return (
    <>
      {mode === "create" && (
        <VaultRoleImport engine="cassandra" projectId={context.projectSlug} onImport={importRole} />
      )}
      <ProviderGroup id="cassandra-connection" presentation="panel">
        <ProviderFields fields={cassandraFields} />
        <SslRejectUnauthorizedField<TCassandraFormValues> />
      </ProviderGroup>
      <StatementAccordion title="Modify CQL Statements" fields={advancedFields} value="advanced" />
    </>
  );
}

export const cassandraFlowProvider = defineFlowProvider({
  provider: DynamicSecretProviders.Cassandra,
  label: "Cassandra",
  schema: cassandraCreateFormSchema,
  getDefaultValues: getCassandraCreateDefaultValues,
  toPayload: getCassandraCreatePayload,
  Renderer: CassandraFields,
  submitLabel: "Submit",
  edit: {
    schema: cassandraEditFormSchema,
    getDefaultValues: getCassandraEditDefaultValues,
    toPayload: getCassandraEditPayload,
    submitLabel: "Save",
    successMessage: "Successfully updated dynamic secret"
  }
});
