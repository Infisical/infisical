import { useFormContext } from "react-hook-form";

import { TSecretSyncForm } from "@app/components/secret-syncs/forms/schemas";
import { Detail, DetailLabel, DetailValue } from "@app/components/v3";
import { SecretSync } from "@app/hooks/api/secretSyncs";

export const BuildkiteSyncReviewFields = () => {
  const { watch } = useFormContext<TSecretSyncForm & { destination: SecretSync.Buildkite }>();
  const { organizationSlug, clusterName, pipelines } = watch("destinationConfig");

  return (
    <>
      <Detail>
        <DetailLabel>Organization</DetailLabel>
        <DetailValue>{organizationSlug}</DetailValue>
      </Detail>
      <Detail>
        <DetailLabel>Cluster</DetailLabel>
        <DetailValue>{clusterName}</DetailValue>
      </Detail>
      <Detail>
        <DetailLabel>Pipelines</DetailLabel>
        <DetailValue>
          {pipelines?.length
            ? pipelines.map(({ name }) => name).join(", ")
            : "All pipelines in the cluster"}
        </DetailValue>
      </Detail>
    </>
  );
};
