import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TVercelSync } from "@app/hooks/api/secretSyncs/types/vercel-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TVercelSync;
};

export const VercelSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
