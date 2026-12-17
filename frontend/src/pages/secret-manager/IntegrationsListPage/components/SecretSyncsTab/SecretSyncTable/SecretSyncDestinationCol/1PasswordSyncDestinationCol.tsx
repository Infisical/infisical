import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TOnePassSync } from "@app/hooks/api/secretSyncs/types/1password-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TOnePassSync;
};

export const OnePassSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
