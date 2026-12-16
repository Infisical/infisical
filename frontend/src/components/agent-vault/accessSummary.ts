import { TAgentVaultDirectGrantCounts } from "@app/hooks/api/agentVault/types";

const countLabel = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

// Who holds a service on its own, such as "1 group, 3 users". Empty when no one does.
export const accessSummaryOf = ({
  directGrants
}: {
  directGrants?: TAgentVaultDirectGrantCounts;
}) => {
  const { users = 0, groups = 0, machineIdentities = 0 } = directGrants ?? {};
  return [
    groups > 0 && countLabel(groups, "group", "groups"),
    users > 0 && countLabel(users, "user", "users"),
    machineIdentities > 0 && countLabel(machineIdentities, "identity", "identities")
  ]
    .filter(Boolean)
    .join(", ");
};
