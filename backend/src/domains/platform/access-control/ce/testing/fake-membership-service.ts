import { TTransaction } from "@app/domains/lib/transactions";

import { ActorRef } from "../models/actor-ref";
import { Membership, TMembershipScope } from "../models/membership";
import { TGrantActor } from "../services/dependencies";
import { TRemoveMembersInput, TRemoveMembersResult } from "../services/memberships/membership-writes";
import {
  TAddMembersRequest,
  TChangeMembershipRequest,
  TMembershipService,
  TResolveMembershipRolesInput
} from "../services/memberships/service";
import { buildAccessControl } from "./build-access-control";

// The real service over in-memory rows, for domains that write memberships through Access Control. `access` exposes
// the seeder, the grant rows and the events recorded, so a test can arrange state and check outcomes.
export class FakeMembershipService implements TMembershipService {
  readonly access = buildAccessControl();

  resolveRoles = (input: TResolveMembershipRolesInput) => this.access.membershipService.resolveRoles(input);

  addMembers = (input: TAddMembersRequest) => this.access.membershipService.addMembers(input);

  changeMembership = (input: TChangeMembershipRequest) => this.access.membershipService.changeMembership(input);

  removeMembers = (input: TRemoveMembersInput): Promise<TRemoveMembersResult> =>
    this.access.membershipService.removeMembers(input);

  getMemberById = (membershipId: string) => this.access.membershipService.getMemberById(membershipId);

  getMember = (scope: TMembershipScope, actor: ActorRef): Promise<Membership | null> =>
    this.access.membershipService.getMember(scope, actor);

  hasDirectMembershipInProject = (input: { orgId: string; projectId: string; actor: ActorRef }) =>
    this.access.membershipService.hasDirectMembershipInProject(input);

  listMembers = (scope: TMembershipScope, filter?: { actorType?: ActorRef["type"] }) =>
    this.access.membershipService.listMembers(scope, filter);

  findReachableProjects = (actor: TGrantActor) => this.access.membershipService.findReachableProjects(actor);

  findOrgsWithActiveMembership = (input: { actor: TGrantActor; orgIds: string[] }) =>
    this.access.membershipService.findOrgsWithActiveMembership(input);

  within = (tx: TTransaction) => this.access.membershipService.within(tx);
}
