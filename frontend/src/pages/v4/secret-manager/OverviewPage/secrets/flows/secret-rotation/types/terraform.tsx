import { Controller, useWatch } from "react-hook-form";
import { Alert } from "@infisical/cipher/ui/alert";
import { Combobox } from "@infisical/cipher/ui/combobox";

import { useV4Adapter } from "../../../../../../data/adapters";
import {
  ReviewSection,
  RotationField,
  SecretsMappingFields,
  TextField,
  useConnectionId,
  useIsUpdate,
  useRotationForm
} from "../fields";
import { SecretRotation, HCP_TERRAFORM_TEAM_TOKEN_DESCRIPTION_PREFIX_MAX_LENGTH } from "../schemas";

function Parameters() {
  const { control, setValue } = useRotationForm();
  const connectionId = useConnectionId() ?? "";
  const isUpdate = useIsUpdate();
  const organization = useWatch({ control, name: "parameters.organizationName" }) ?? "";
  const secrets = useV4Adapter("secrets");
  const organizations = secrets.useTerraformCloudOrganizationNames(connectionId, {
    enabled: Boolean(connectionId)
  });
  const teams = secrets.useTerraformCloudTeams(
    { connectionId, organizationName: organization },
    { enabled: Boolean(connectionId && organization) }
  );
  return (
    <>
      <Alert tone="info" title="Connection requirements">
        Use an organization owner token or a token with the Manage teams permission.
      </Alert>
      <Controller
        control={control}
        name="parameters.organizationName"
        render={({ field, fieldState }) => (
          <RotationField label="Organization" error={fieldState.error?.message}>
            <Combobox
              label="Organization"
              value={field.value ?? ""}
              onValueChange={(value) => {
                if (field.value !== value) setValue("parameters.teamId", "");
                field.onChange(value);
              }}
              disabled={isUpdate || !connectionId}
              loading={Boolean(connectionId && organizations.isPending)}
              emptyText={
                organizations.error ? "Unable to load organizations." : "No organizations found."
              }
              options={(organizations.data ?? []).map(({ name }) => ({ label: name, value: name }))}
            />
          </RotationField>
        )}
      />
      <Controller
        control={control}
        name="parameters.teamId"
        render={({ field, fieldState }) => (
          <RotationField label="Team" error={fieldState.error?.message}>
            <Combobox
              label="Team"
              value={field.value ?? ""}
              onValueChange={field.onChange}
              disabled={isUpdate || !organization || !connectionId}
              loading={Boolean(connectionId && organization && teams.isPending)}
              emptyText={teams.error ? "Unable to load teams." : "No teams found."}
              options={(teams.data ?? []).map(({ id, name }) => ({ label: name, value: id }))}
            />
          </RotationField>
        )}
      />
      <TextField
        name="parameters.description"
        label="Description prefix"
        optional
        maxLength={HCP_TERRAFORM_TEAM_TOKEN_DESCRIPTION_PREFIX_MAX_LENGTH}
      />
    </>
  );
}

function Mappings() {
  return (
    <SecretsMappingFields
      items={[
        { name: "Token ID", key: "tokenId", placeholder: "HCP_TERRAFORM_TEAM_TOKEN_ID" },
        { name: "Token", key: "token", placeholder: "HCP_TERRAFORM_TEAM_TOKEN" }
      ]}
    />
  );
}

function Review() {
  const { control } = useRotationForm();
  const [org, team, description, tokenId, token] = useWatch({
    control,
    name: [
      "parameters.organizationName",
      "parameters.teamId",
      "parameters.description",
      "secretsMapping.tokenId",
      "secretsMapping.token"
    ]
  });
  return (
    <>
      <ReviewSection
        label="Parameters"
        items={[
          ["Organization", org],
          ["Team", team],
          ["Description prefix", description]
        ]}
      />
      <ReviewSection
        label="Secrets Mapping"
        items={[
          ["Token ID", tokenId],
          ["Token", token]
        ]}
      />
    </>
  );
}

export const terraformViews = {
  [SecretRotation.HcpTerraformTeamToken]: { Parameters, Mappings, Review }
};
