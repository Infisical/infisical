import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TOctopusDeploySync } from "@app/hooks/api/secretSyncs/types/octopus-deploy-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TOctopusDeploySync;
};

export const OctopusDeploySyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
