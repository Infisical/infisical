import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TSpaceliftSync } from "@app/hooks/api/secretSyncs/types/spacelift-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TSpaceliftSync;
};

export const SpaceliftSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
