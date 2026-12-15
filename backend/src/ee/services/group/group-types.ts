import { OrderByDirection, TActorInput } from "@app/lib/types";

export type TDeleteGroupDTO = {
  id: string;
} & TActorInput;

export type TListGroupUsersDTO = {
  id: string;
  offset: number;
  limit: number;
  username?: string;
  search?: string;
  filter?: FilterReturnedUsers;
} & TActorInput;

export type TListGroupMachineIdentitiesDTO = {
  id: string;
  offset: number;
  limit: number;
  search?: string;
  filter?: FilterReturnedMachineIdentities;
} & TActorInput;

export type TListGroupMembersDTO = {
  id: string;
  offset: number;
  limit: number;
  search?: string;
  orderBy?: GroupMembersOrderBy;
  orderDirection?: OrderByDirection;
  memberTypeFilter?: FilterMemberType[];
} & TActorInput;

export type TListGroupProjectsDTO = {
  id: string;
  offset: number;
  limit: number;
  search?: string;
  filter?: FilterReturnedProjects;
  orderBy?: GroupProjectsOrderBy;
  orderDirection?: OrderByDirection;
} & TActorInput;

export type TListProjectGroupUsersDTO = TListGroupUsersDTO & {
  projectId: string;
};

export type TAddMachineIdentityToGroupDTO = {
  id: string;
  identityId: string;
} & TActorInput;

export type TRemoveMachineIdentityFromGroupDTO = {
  id: string;
  identityId: string;
} & TActorInput;

export enum FilterReturnedUsers {
  EXISTING_MEMBERS = "existingMembers",
  NON_MEMBERS = "nonMembers"
}

export enum FilterReturnedMachineIdentities {
  ASSIGNED_MACHINE_IDENTITIES = "assignedMachineIdentities",
  NON_ASSIGNED_MACHINE_IDENTITIES = "nonAssignedMachineIdentities"
}

export enum FilterReturnedProjects {
  ASSIGNED_PROJECTS = "assignedProjects",
  UNASSIGNED_PROJECTS = "unassignedProjects"
}

export enum GroupProjectsOrderBy {
  Name = "name"
}

export enum GroupMembersOrderBy {
  Name = "name"
}

export enum FilterMemberType {
  USERS = "users",
  MACHINE_IDENTITIES = "machineIdentities"
}
