import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TDaytonaSync } from "@app/hooks/api/secretSyncs/types/daytona-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TDaytonaSync;
};

export const DaytonaSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
