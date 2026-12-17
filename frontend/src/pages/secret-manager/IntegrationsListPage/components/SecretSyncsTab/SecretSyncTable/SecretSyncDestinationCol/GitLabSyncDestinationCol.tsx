import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TGitLabSync } from "@app/hooks/api/secretSyncs/types/gitlab-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TGitLabSync;
};

export const GitLabSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
