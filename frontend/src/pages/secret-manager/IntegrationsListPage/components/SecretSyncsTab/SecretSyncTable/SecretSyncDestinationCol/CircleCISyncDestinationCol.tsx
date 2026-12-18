import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TSecretSync } from "@app/hooks/api/secretSyncs";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TSecretSync;
};

export const CircleCISyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
