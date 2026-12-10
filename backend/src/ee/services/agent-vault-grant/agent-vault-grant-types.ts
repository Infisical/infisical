import { TAgentVaultProjectScoped } from "../agent-vault-access-bundle/agent-vault-access-bundle-types";
import { AgentVaultMemberType } from "../agent-vault/agent-vault-enums";

// The project resources a user, machine identity or group can be granted on their own, outside an access bundle.
export enum AgentVaultGrantResource {
  Service = "service",
  Skill = "skill"
}

type TGrantResourceRef = { resource: AgentVaultGrantResource; resourceId: string };

export type TListGrantMembersDTO = TAgentVaultProjectScoped &
  TGrantResourceRef & {
    actorType?: AgentVaultMemberType;
    search?: string;
    limit: number;
    offset: number;
  };

export type TChangeGrantMembersDTO = TAgentVaultProjectScoped &
  TGrantResourceRef & {
    userIds: string[];
    groupIds: string[];
    machineIdentityIds: string[];
  };
