import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { THCVaultSync } from "@app/hooks/api/secretSyncs/types/hc-vault-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: THCVaultSync;
};

export const HCVaultSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
