import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TRailwaySync } from "@app/hooks/api/secretSyncs/types/railway-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TRailwaySync;
};

export const RailwaySyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
