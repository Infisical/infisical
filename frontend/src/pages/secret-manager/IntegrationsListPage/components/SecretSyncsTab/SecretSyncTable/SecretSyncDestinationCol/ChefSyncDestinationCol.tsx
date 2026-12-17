import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TChefSync } from "@app/hooks/api/secretSyncs/types/chef-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TChefSync;
};

export const ChefSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
