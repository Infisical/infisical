import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TTravisCISync } from "@app/hooks/api/secretSyncs/types/travis-ci-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TTravisCISync;
};

export const TravisCISyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
