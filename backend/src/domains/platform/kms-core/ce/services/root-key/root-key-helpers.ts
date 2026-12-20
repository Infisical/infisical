import { InternalRootKeyStatus, RootKeyConfig } from "../../models/root-key-config";
import { TKmsCoreStores } from "../dependencies";

// False when the row was already gone, so a concurrent removal can't report a deletion that didn't happen. A KEK
// wraps one copy of every root key, so its history entry retires with the last copy a pod could still need.
export const removeRootKeyConfig = async (stores: TKmsCoreStores, row: RootKeyConfig): Promise<boolean> => {
  if (!(await stores.rootKeyConfigStore.delete(row.id))) return false;
  if (!row.kekLabel) return true;

  const remaining = await stores.rootKeyConfigStore.findAll();
  const stillInUse = remaining.some(
    (config) => config.kekLabel === row.kekLabel && config.internalRootKeyStatus !== InternalRootKeyStatus.Retired
  );
  if (stillInUse) return true;

  const entry = await stores.kekHistoryStore.findActiveByLabel(row.kekLabel);
  if (entry) {
    entry.retire(new Date());
    await stores.kekHistoryStore.save(entry);
  }
  return true;
};
