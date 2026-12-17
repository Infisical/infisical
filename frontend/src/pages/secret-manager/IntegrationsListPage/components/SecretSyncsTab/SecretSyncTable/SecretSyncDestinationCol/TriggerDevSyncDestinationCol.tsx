import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TTriggerDevSync } from "@app/hooks/api/secretSyncs/types/trigger-dev-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TTriggerDevSync;
};

export const TriggerDevSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
