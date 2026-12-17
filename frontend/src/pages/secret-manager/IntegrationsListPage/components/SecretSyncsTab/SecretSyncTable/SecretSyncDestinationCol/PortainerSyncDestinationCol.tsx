import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TPortainerSync } from "@app/hooks/api/secretSyncs/types/portainer-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TPortainerSync;
};

export const PortainerSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
