import { Detail, DetailLabel, DetailValue } from "@app/components/v3";
import { TBuildkiteSync } from "@app/hooks/api/secretSyncs/types/buildkite-sync";

type Props = {
  secretSync: TBuildkiteSync;
};

export const BuildkiteSyncDestinationSection = ({ secretSync }: Props) => {
  const { organizationSlug, clusterName, pipelines } = secretSync.destinationConfig;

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
