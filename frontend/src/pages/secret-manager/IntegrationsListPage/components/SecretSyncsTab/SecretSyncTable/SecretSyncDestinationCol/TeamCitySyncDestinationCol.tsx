import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TTeamCitySync } from "@app/hooks/api/secretSyncs/types/teamcity-sync";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TTeamCitySync;
};

export const TeamCitySyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
