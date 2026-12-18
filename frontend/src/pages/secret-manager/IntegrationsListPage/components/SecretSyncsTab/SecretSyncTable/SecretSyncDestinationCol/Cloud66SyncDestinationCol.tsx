import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TCloud66Sync } from "@app/hooks/api/secretSyncs/types/cloud-66-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TCloud66Sync;
};

export const Cloud66SyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
