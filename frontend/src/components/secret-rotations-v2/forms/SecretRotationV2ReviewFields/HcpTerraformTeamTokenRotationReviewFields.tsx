import { useFormContext } from "react-hook-form";

import { TSecretRotationV2Form } from "@app/components/secret-rotations-v2/forms/schemas";
import { ReviewField } from "@app/components/secret-rotations-v2/forms/shared";
import {
  useTerraformCloudConnectionListOrganizations,
  useTerraformCloudConnectionListTeams
} from "@app/hooks/api/appConnections/terraform-cloud";
import { SecretRotation } from "@app/hooks/api/secretRotationsV2";

import { SecretRotationReviewSection } from "./shared";

export const HcpTerraformTeamTokenRotationReviewFields = () => {
  const { watch } = useFormContext<
    TSecretRotationV2Form & {
      type: SecretRotation.HcpTerraformTeamToken;
    }
  >();

  const [connectionId, { organizationName, teamId, description }, { tokenId, token }] = watch([
    "connection.id",
    "parameters",
    "secretsMapping"
  ]);

  const { data: organizations } = useTerraformCloudConnectionListOrganizations(connectionId, {
    enabled: Boolean(connectionId)
  });
  const { data: teams } = useTerraformCloudConnectionListTeams(connectionId, organizationName, {
    enabled: Boolean(connectionId && organizationName)
  });

  const team = teams?.find(({ id }) => id === teamId);

  return (
    <>
      <SecretRotationReviewSection label="Parameters">
        <ReviewField label="Organization">
          {organizations?.find((organization) => organization.name === organizationName)?.name ??
            organizationName}
        </ReviewField>
        <ReviewField label="Team">{team?.name ?? teamId}</ReviewField>
        {description && <ReviewField label="Description Prefix">{description}</ReviewField>}
      </SecretRotationReviewSection>
      <SecretRotationReviewSection label="Secrets Mapping">
        <ReviewField label="Token ID">{tokenId}</ReviewField>
        <ReviewField label="Token">{token}</ReviewField>
      </SecretRotationReviewSection>
    </>
  );
};
