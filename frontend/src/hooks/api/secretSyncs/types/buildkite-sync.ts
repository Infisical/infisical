import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { SecretSync } from "@app/hooks/api/secretSyncs/enums";
import { TRootSecretSync } from "@app/hooks/api/secretSyncs/types/root-sync";

export type TBuildkiteSync = TRootSecretSync & {
  destination: SecretSync.Buildkite;
  destinationConfig: {
    organizationSlug: string;
    clusterId: string;
    clusterName: string;
    pipelines?: { id: string; name: string }[];
  };
  connection: {
    app: AppConnection.Buildkite;
    name: string;
    id: string;
  };
};
