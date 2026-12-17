import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { THasuraCloudSync } from "@app/hooks/api/secretSyncs/types/hasura-cloud-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: THasuraCloudSync;
};

export const HasuraCloudSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
