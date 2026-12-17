import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TNetlifySync } from "@app/hooks/api/secretSyncs/types/netlify-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TNetlifySync;
};

export const NetlifySyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
