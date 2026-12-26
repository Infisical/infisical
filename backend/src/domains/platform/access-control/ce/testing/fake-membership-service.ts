import { Actor, TPrincipalActor, TPrincipalActorKind } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TTransaction } from "@app/domains/lib/transactions";

import { Membership, TMembershipScope } from "../models/membership";
import {
  TIdentityMembershipScopeQuery,
  TPrincipalScope,
  TReachableProjectsPage,
  TUserAccountState,
  TUserIdPage
} from "../services/dependencies";
import { TRemoveMembersInput, TRemoveMembersResult } from "../services/memberships/membership-writes";
import {
  TAddMembersRequest,
  TChangeMembershipRequest,
  TMembershipService,
  TResolveMembershipRolesInput
} from "../services/memberships/service";
import { buildAccessControl } from "./build-access-control";

// The real service over in-memory rows. `access` has the seeder, the grant rows and the recorded events.
export class FakeMembershipService implements TMembershipService {
  readonly access = buildAccessControl();

  resolveRoles = (input: TResolveMembershipRolesInput) => this.access.membershipService.resolveRoles(input);

  addMembers = (input: TAddMembersRequest) => this.access.membershipService.addMembers(input);

  changeMembership = (input: TChangeMembershipRequest) => this.access.membershipService.changeMembership(input);

  removeMembers = (input: TRemoveMembersInput): Promise<TRemoveMembersResult> =>
    this.access.membershipService.removeMembers(input);

  getMemberById = (membershipId: string) => this.access.membershipService.getMemberById(membershipId);

  getMember = (scope: TMembershipScope, actor: Actor, options?: TReadOptions): Promise<Membership | null> =>
    this.access.membershipService.getMember(scope, actor, options);

  hasDirectMembershipInProject = (input: { orgId: string; projectId: string; actor: Actor }) =>
    this.access.membershipService.hasDirectMembershipInProject(input);

  listMembers = (scope: TMembershipScope, filter?: { actorType?: Actor["type"] }) =>
    this.access.membershipService.listMembers(scope, filter);

  getMembersByIds = (scope: TMembershipScope, ids: string[], filter?: { actorType?: Actor["type"] }) =>
    this.access.membershipService.getMembersByIds(scope, ids, filter);

  pageReachableProjects = (input: TReachableProjectsPage) => this.access.membershipService.pageReachableProjects(input);

  findEffectiveOrgMembership: TMembershipService["findEffectiveOrgMembership"] = (input, options) =>
    this.access.membershipService.findEffectiveOrgMembership(input, options);

  findOrgsWithActiveMembership = (input: { actor: TPrincipalActor; orgIds: string[] }) =>
    this.access.membershipService.findOrgsWithActiveMembership(input);

  listUserOrgMemberships = (userId: string) => this.access.membershipService.listUserOrgMemberships(userId);

  listOrgMembershipsReaching = (actor: TPrincipalActor) =>
    this.access.membershipService.listOrgMembershipsReaching(actor);

  pageSignInUserIds = (input: TUserIdPage & { orgIds: string[]; excludeUserId: string }) =>
    this.access.membershipService.pageSignInUserIds(input);

  listOrgsWhereUserIsLastRoleHolder = (input: { userId: string; role: string }) =>
    this.access.membershipService.listOrgsWhereUserIsLastRoleHolder(input);

  listUserRoleAssignmentsInOrgs = (input: { orgIds: string[]; role: string }) =>
    this.access.membershipService.listUserRoleAssignmentsInOrgs(input);

  findUsersWithActiveOrgMembership = (input: { orgId: string; userIds: string[] }) =>
    this.access.membershipService.findUsersWithActiveOrgMembership(input);

  listUserMemberIdsHoldingRole = (input: { orgId: string }) =>
    this.access.membershipService.listUserMemberIdsHoldingRole(input);

  countAcceptedUserMembers = (orgId: string) => this.access.membershipService.countAcceptedUserMembers(orgId);

  pageAcceptedUserMemberIds = (input: TUserIdPage & { orgId: string }) =>
    this.access.membershipService.pageAcceptedUserMemberIds(input);

  getProjectFavorites = (input: { orgId: string; userId: string }) =>
    this.access.membershipService.getProjectFavorites(input);

  setProjectFavorites = (input: { orgId: string; userId: string; projectIds: string[] }) =>
    this.access.membershipService.setProjectFavorites(input);

  recordUserLogin = (input: { userId: string; orgId: string; authMethod: string }) =>
    this.access.membershipService.recordUserLogin(input);

  recordIdentityLogin = (input: { identityId: string; orgId: string; projectId?: string | null; authMethod: string }) =>
    this.access.membershipService.recordIdentityLogin(input);

  acceptUserInvitation = (input: { userId: string; orgId: string; onlyIfInvited: boolean }) =>
    this.access.membershipService.acceptUserInvitation(input);

  getMembersByActors = (scope: TMembershipScope, actors: Actor[], options?: TReadOptions) =>
    this.access.membershipService.getMembersByActors(scope, actors, options);

  listInvitationsDue = () => this.access.membershipService.listInvitationsDue();

  markInvited = (membershipIds: string[]) => this.access.membershipService.markInvited(membershipIds);

  findUsersWithActiveOrgAccess = (orgId: string, userIds: string[]) =>
    this.access.membershipService.findUsersWithActiveOrgAccess(orgId, userIds);

  findIdentitiesWithActiveOrgAccess = (orgId: string, identityIds: string[]) =>
    this.access.membershipService.findIdentitiesWithActiveOrgAccess(orgId, identityIds);

  listIdentitiesWithActiveOrgAccess = (orgId: string) =>
    this.access.membershipService.listIdentitiesWithActiveOrgAccess(orgId);

  listDirectIdentityIds = (scope: TMembershipScope, filter?: { identityIds?: string[] }) =>
    this.access.membershipService.listDirectIdentityIds(scope, filter);

  countIdentitiesInProjects = (projectIds: string[]) =>
    this.access.membershipService.countIdentitiesInProjects(projectIds);

  listScopeIdentityMemberships = (query: TIdentityMembershipScopeQuery) =>
    this.access.membershipService.listScopeIdentityMemberships(query);

  listIdentityOrgLogins = (input: { orgIds: string[]; identityIds: string[] }) =>
    this.access.membershipService.listIdentityOrgLogins(input);

  listAttributes = (input: { actorType: TPrincipalActorKind; actorIds: string[]; orgId?: string }) =>
    this.access.membershipService.listAttributes(input);

  findUsersWithAcceptedOrgAccess = (orgId: string, accounts: TUserAccountState[], options?: TReadOptions) =>
    this.access.membershipService.findUsersWithAcceptedOrgAccess(orgId, accounts, options);

  findPrincipalsInScopes = (input: { scopes: TPrincipalScope[] }, options?: TReadOptions) =>
    this.access.membershipService.findPrincipalsInScopes(input, options);

  findProjectMemberIds = (
    input: { projectId: string; userIds: string[]; groupIds: string[] },
    options?: TReadOptions
  ) => this.access.membershipService.findProjectMemberIds(input, options);

  within = (tx: TTransaction) => this.access.membershipService.within(tx);
}
