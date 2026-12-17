import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TDevinSync } from "@app/hooks/api/secretSyncs/types/devin-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TDevinSync;
};

export const DevinSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
