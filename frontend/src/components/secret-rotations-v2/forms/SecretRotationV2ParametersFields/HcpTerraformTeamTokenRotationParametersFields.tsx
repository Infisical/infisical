import { Controller, useFormContext, useWatch } from "react-hook-form";
import { InfoIcon } from "lucide-react";

import { TSecretRotationV2Form } from "@app/components/secret-rotations-v2/forms/schemas";
import { HCP_TERRAFORM_TEAM_TOKEN_DESCRIPTION_PREFIX_MAX_LENGTH } from "@app/components/secret-rotations-v2/forms/schemas/hcp-terraform-team-token-rotation-schema";
import { FieldLabelWithTooltip } from "@app/components/secret-rotations-v2/forms/shared";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Combobox,
  Field,
  FieldError,
  FieldFeedback,
  Input
} from "@app/components/v3";
import {
  useTerraformCloudConnectionListOrganizationNames,
  useTerraformCloudConnectionListTeams
} from "@app/hooks/api/appConnections/terraform-cloud";
import { SecretRotation } from "@app/hooks/api/secretRotationsV2";

export const HcpTerraformTeamTokenRotationParametersFields = () => {
  const { control, setValue } = useFormContext<
    TSecretRotationV2Form & {
      type: SecretRotation.HcpTerraformTeamToken;
    }
  >();

  const isUpdate = Boolean(useWatch({ control, name: "id" }));
  const connectionId = useWatch({ control, name: "connection.id" });
  const organizationName = useWatch({ control, name: "parameters.organizationName" });

  const {
    data: organizations,
    error: organizationsError,
    isPending: isOrganizationsPending
  } = useTerraformCloudConnectionListOrganizationNames(connectionId, {
    enabled: Boolean(connectionId)
  });

  const {
    data: teams,
    error: teamsError,
    isPending: isTeamsPending
  } = useTerraformCloudConnectionListTeams(connectionId, organizationName, {
    enabled: Boolean(connectionId && organizationName)
  });

  return (
    <>
      <Alert variant="info">
        <InfoIcon />
        <AlertTitle>Connection requirements</AlertTitle>
        <AlertDescription>
          The connection token must be an organization owner token or a user or team token with the
          &quot;Manage teams&quot; permission.
        </AlertDescription>
      </Alert>
      <Controller
        name="parameters.organizationName"
        control={control}
        render={({ field: { value, onChange }, fieldState: { error } }) => (
          <Field data-invalid={Boolean(error)}>
            <FieldLabelWithTooltip
              id="hcp-terraform-organization-label"
              htmlFor="hcp-terraform-organization"
              tooltip="The organization that owns the team. You can't change it after you create the rotation."
            >
              Organization
            </FieldLabelWithTooltip>
            <Combobox
              id="hcp-terraform-organization"
              aria-labelledby="hcp-terraform-organization-label"
              isError={Boolean(error)}
              isLoading={isOrganizationsPending && Boolean(connectionId)}
              loadingMessage="Loading HCP Terraform organizations..."
              isDisabled={!connectionId || isUpdate}
              value={value || null}
              onValueChange={(option) => {
                if (!option || option === value) return;
                onChange(option);
                setValue("parameters.teamId", "");
              }}
              onClear={() => {
                onChange("");
                setValue("parameters.teamId", "");
              }}
              clearAriaLabel="Clear organization"
              options={(organizations ?? []).map((organization) => organization.name)}
              placeholder="Select an organization..."
              getOptionLabel={(name) => name}
              getOptionValue={(name) => name}
              emptyMessage={() =>
                organizationsError
                  ? "Unable to load HCP Terraform organizations. Try again."
                  : "No organizations found."
              }
              modal
            />
            {(isUpdate || error?.message) && (
              <FieldFeedback
                description={isUpdate ? "Cannot be updated." : undefined}
                error={error?.message}
              />
            )}
          </Field>
        )}
      />
      <Controller
        name="parameters.teamId"
        control={control}
        render={({ field: { value, onChange }, fieldState: { error } }) => (
          <Field data-invalid={Boolean(error)}>
            <FieldLabelWithTooltip
              id="hcp-terraform-team-label"
              htmlFor="hcp-terraform-team"
              tooltip="The team Infisical creates tokens for. You can't change it after you create the rotation."
            >
              Team
            </FieldLabelWithTooltip>
            <Combobox
              id="hcp-terraform-team"
              aria-labelledby="hcp-terraform-team-label"
              isError={Boolean(error)}
              isLoading={isTeamsPending && Boolean(connectionId && organizationName)}
              loadingMessage="Loading HCP Terraform teams..."
              isDisabled={!connectionId || !organizationName || isUpdate}
              value={value || null}
              onValueChange={(option) => {
                if (!option || option === value) return;
                onChange(option);
              }}
              onClear={() => onChange("")}
              clearAriaLabel="Clear team"
              options={(teams ?? []).map((team) => team.id)}
              placeholder="Select a team..."
              getOptionLabel={(id) => teams?.find((team) => team.id === id)?.name ?? id}
              renderOption={(id) => teams?.find((team) => team.id === id)?.name ?? id}
              getOptionValue={(id) => id}
              emptyMessage={() => {
                if (!organizationName) return "Select an organization first.";
                if (teamsError) return "Unable to load HCP Terraform teams. Try again.";
                return "No teams found.";
              }}
              modal
            />
            {(isUpdate || error?.message) && (
              <FieldFeedback
                description={isUpdate ? "Cannot be updated." : undefined}
                error={error?.message}
              />
            )}
          </Field>
        )}
      />
      <Controller
        name="parameters.description"
        control={control}
        render={({ field: { value, ...field }, fieldState: { error } }) => (
          <Field data-invalid={Boolean(error)}>
            <FieldLabelWithTooltip
              htmlFor="hcp-terraform-token-description"
              tooltip="Infisical appends -infisical- and a timestamp so each rotated token is distinct."
            >
              Description Prefix
            </FieldLabelWithTooltip>
            <Input
              {...field}
              value={value ?? ""}
              id="hcp-terraform-token-description"
              placeholder="Optional"
              maxLength={HCP_TERRAFORM_TEAM_TOKEN_DESCRIPTION_PREFIX_MAX_LENGTH}
              isError={Boolean(error)}
            />
            <FieldError>{error?.message}</FieldError>
          </Field>
        )}
      />
    </>
  );
};
