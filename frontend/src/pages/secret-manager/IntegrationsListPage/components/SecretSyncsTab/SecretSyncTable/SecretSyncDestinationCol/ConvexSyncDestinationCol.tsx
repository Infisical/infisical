import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TConvexSync } from "@app/hooks/api/secretSyncs/types/convex-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TConvexSync;
};

export const ConvexSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
