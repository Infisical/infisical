import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TCoolifySync } from "@app/hooks/api/secretSyncs/types/coolify-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TCoolifySync;
};

export const CoolifySyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
