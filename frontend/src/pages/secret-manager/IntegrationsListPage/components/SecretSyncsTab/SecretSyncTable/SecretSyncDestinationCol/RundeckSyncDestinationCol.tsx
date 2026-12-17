import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TRundeckSync } from "@app/hooks/api/secretSyncs/types/rundeck-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TRundeckSync;
};

export const RundeckSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
