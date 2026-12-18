import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TChecklySync } from "@app/hooks/api/secretSyncs/types/checkly-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TChecklySync;
};

export const ChecklySyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
