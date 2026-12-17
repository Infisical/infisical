import { getSecretSyncDestinationColValues } from "@app/helpers/secretSyncDestination";
import { TSupabaseSync } from "@app/hooks/api/secretSyncs/types/supabase";

import { SecretSyncTableCell } from "../SecretSyncTableCell";

type Props = {
  secretSync: TSupabaseSync;
};

export const SupabaseSyncDestinationCol = ({ secretSync }: Props) => {
  const { primaryText, secondaryText } = getSecretSyncDestinationColValues(secretSync);

  return <SecretSyncTableCell primaryText={primaryText} secondaryText={secondaryText} />;
};
