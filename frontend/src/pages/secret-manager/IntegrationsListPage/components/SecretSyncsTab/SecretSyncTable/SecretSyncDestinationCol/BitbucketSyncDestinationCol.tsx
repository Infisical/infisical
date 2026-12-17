import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TBitbucketSync } from "@app/hooks/api/secretSyncs/types/bitbucket-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TBitbucketSync;
};

export const BitbucketSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
