import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TBuildkiteSync } from "@app/hooks/api/secretSyncs/types/buildkite-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TBuildkiteSync;
};

export const BuildkiteSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
