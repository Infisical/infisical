import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TJenkinsSync } from "@app/hooks/api/secretSyncs/types/jenkins-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TJenkinsSync;
};

export const JenkinsSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
