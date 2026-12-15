import { TAgentVaultDirectGrantCounts } from "@app/hooks/api/agentVault/types";

const countLabel = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

// Who can use a service besides admins, such as "2 bundles, 1 group, 3 users". Empty when only admins can.
export const accessSummaryOf = ({
  bundles = 0,
  directGrants
}: {
  bundles?: number;
  directGrants?: TAgentVaultDirectGrantCounts;
}) => {
  const { users = 0, groups = 0, machineIdentities = 0 } = directGrants ?? {};
  return [
    bundles > 0 && countLabel(bundles, "bundle", "bundles"),
    groups > 0 && countLabel(groups, "group", "groups"),
    users > 0 && countLabel(users, "user", "users"),
    machineIdentities > 0 && countLabel(machineIdentities, "identity", "identities")
  ]
    .filter(Boolean)
    .join(", ");
};
