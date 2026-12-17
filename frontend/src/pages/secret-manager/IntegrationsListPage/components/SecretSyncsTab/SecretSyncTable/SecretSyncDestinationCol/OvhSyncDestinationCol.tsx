import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TOvhSync } from "@app/hooks/api/secretSyncs/types/ovh-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TOvhSync;
};

export const OvhSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
