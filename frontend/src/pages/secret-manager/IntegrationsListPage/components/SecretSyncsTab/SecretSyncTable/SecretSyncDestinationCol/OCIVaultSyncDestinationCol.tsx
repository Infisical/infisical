import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TOCIVaultSync } from "@app/hooks/api/secretSyncs/types/oci-vault-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TOCIVaultSync;
};

export const OCIVaultSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
