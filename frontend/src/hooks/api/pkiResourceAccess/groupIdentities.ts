import { apiRequest } from "@app/config/request";
import { FilterReturnedMachineIdentities } from "@app/hooks/api/groups/types";

export type TGroupIdentity = { id: string; name: string };

// The route caps limit at 100, and without the filter it lists every org identity.
const GROUP_IDENTITIES_PAGE_SIZE = 100;

export const groupIdentitiesQueryKey = (groupId: string) =>
  ["pki-resource-candidates", "group-identities", groupId] as const;

export const fetchAllGroupIdentities = async (
  groupId: string,
  offset = 0
): Promise<TGroupIdentity[]> => {
  const { data } = await apiRequest.get<{
    machineIdentities: TGroupIdentity[];
    totalCount: number;
  }>(`/api/v1/groups/${groupId}/machine-identities`, {
    params: {
      offset,
      limit: GROUP_IDENTITIES_PAGE_SIZE,
      filter: FilterReturnedMachineIdentities.ASSIGNED_MACHINE_IDENTITIES
    }
  });
  const nextOffset = offset + data.machineIdentities.length;
  if (data.machineIdentities.length === 0 || nextOffset >= data.totalCount) {
    return data.machineIdentities;
  }
  return [...data.machineIdentities, ...(await fetchAllGroupIdentities(groupId, nextOffset))];
};
