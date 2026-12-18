import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TGcpSync } from "@app/hooks/api/secretSyncs/types/gcp-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TGcpSync;
};

export const GcpSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
