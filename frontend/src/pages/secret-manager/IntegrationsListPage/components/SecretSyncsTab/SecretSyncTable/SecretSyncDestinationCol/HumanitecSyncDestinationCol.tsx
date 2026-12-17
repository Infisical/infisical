import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { THumanitecSync } from "@app/hooks/api/secretSyncs/types/humanitec-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: THumanitecSync;
};

export const HumanitecSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
