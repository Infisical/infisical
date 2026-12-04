import { Detail, DetailLabel, DetailValue } from "@app/components/v3";
import { TBuildkiteSync } from "@app/hooks/api/secretSyncs/types/buildkite-sync";

type Props = {
  secretSync: TBuildkiteSync;
};

export const BuildkiteSyncDestinationSection = ({ secretSync }: Props) => {
  const { organizationSlug, clusterName } = secretSync.destinationConfig;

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
    </>
  );
};
