import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TFlyioSync } from "@app/hooks/api/secretSyncs/types/flyio-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TFlyioSync;
};

export const FlyioSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
