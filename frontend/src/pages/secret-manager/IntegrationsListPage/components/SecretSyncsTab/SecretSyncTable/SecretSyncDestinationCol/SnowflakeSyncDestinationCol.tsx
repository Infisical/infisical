import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TSnowflakeSync } from "@app/hooks/api/secretSyncs/types/snowflake-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TSnowflakeSync;
};

export const SnowflakeSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
