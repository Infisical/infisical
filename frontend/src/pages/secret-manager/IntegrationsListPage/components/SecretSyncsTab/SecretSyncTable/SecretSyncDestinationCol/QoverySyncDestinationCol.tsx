import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TQoverySync } from "@app/hooks/api/secretSyncs/types/qovery-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TQoverySync;
};

export const QoverySyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
