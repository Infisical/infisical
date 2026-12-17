import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TNorthflankSync } from "@app/hooks/api/secretSyncs/types/northflank-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TNorthflankSync;
};

export const NorthflankSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
