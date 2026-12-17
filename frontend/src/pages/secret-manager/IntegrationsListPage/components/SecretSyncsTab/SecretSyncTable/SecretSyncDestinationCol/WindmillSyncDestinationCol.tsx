import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TWindmillSync } from "@app/hooks/api/secretSyncs/types/windmill-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TWindmillSync;
};

export const WindmillSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
