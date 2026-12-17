import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TKeeperSync } from "@app/hooks/api/secretSyncs/types/keeper-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TKeeperSync;
};

export const KeeperSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
