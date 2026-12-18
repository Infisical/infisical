import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TOnaSync } from "@app/hooks/api/secretSyncs/types/ona-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TOnaSync;
};

export const OnaSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
