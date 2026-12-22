import { filter as scimFilter, parse } from "scim2-parse-filter";

import { OrgMembershipStatus, TGroups } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { UserAliasType } from "@app/domains/platform/user-accounts/ce/module";

import {
  TScimDirectoryStore,
  TScimGroupMember,
  TScimMember,
  TScimMemberQuery,
  TScimOrgMembership
} from "../services/dependencies";

export type TScimDirectoryUser = {
  id: string;
  username: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  isGhost: boolean;
};

export type TScimDirectoryMembership = {
  id: string;
  orgId: string;
  userId: string;
  status: OrgMembershipStatus;
  isActive: boolean;
  // The role a test reads back after a SCIM write changed it.
  role: string;
  customRoleId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type TScimDirectoryAlias = {
  id: string;
  userId: string;
  orgId: string;
  aliasType: UserAliasType;
  externalId: string;
  createdAt: Date;
};

export type TScimDirectoryState = {
  users: TScimDirectoryUser[];
  memberships: TScimDirectoryMembership[];
  aliases: TScimDirectoryAlias[];
  groups: TGroups[];
  groupUsers: { groupId: string; userId: string; isPending: boolean }[];
  // Orgs that are sub-orgs, mapped to their root.
  subOrgRoots: Map<string, string>;
};

export type TScimDirectoryRead = { method: string; inTransaction: boolean; readFrom?: string };

const emptyState = (): TScimDirectoryState => ({
  users: [],
  memberships: [],
  aliases: [],
  groups: [],
  groupUsers: [],
  subOrgRoots: new Map()
});

const copyState = (state: TScimDirectoryState): TScimDirectoryState => ({
  users: state.users.map((row) => ({ ...row })),
  memberships: state.memberships.map((row) => ({ ...row })),
  aliases: state.aliases.map((row) => ({ ...row })),
  groups: state.groups.map((row) => ({ ...row })),
  groupUsers: state.groupUsers.map((row) => ({ ...row })),
  subOrgRoots: new Map(state.subOrgRoots)
});

// The org's people and groups the SCIM directory reads, held in one state the SCIM test doubles also write. Each read
// is logged with whether it ran in a transaction (the store `transactional()` returns) and where it asked to read.
export class InMemoryScimDirectoryStore implements TScimDirectoryStore {
  constructor(
    private readonly shared: { state: TScimDirectoryState; reads: TScimDirectoryRead[] } = {
      state: emptyState(),
      reads: []
    },
    private readonly inTransaction = false
  ) {}

  get state(): TScimDirectoryState {
    return this.shared.state;
  }

  get reads(): TScimDirectoryRead[] {
    return this.shared.reads;
  }

  transactional(): InMemoryScimDirectoryStore {
    return new InMemoryScimDirectoryStore(this.shared, true);
  }

  async listMembers(
    { offset, limit, ...query }: TScimMemberQuery & { offset?: number; limit?: number },
    options?: TReadOptions
  ): Promise<TScimMember[]> {
    this.log("listMembers", options);
    const members = this.members(query);
    return members.slice(offset ?? 0, limit ? (offset ?? 0) + limit : undefined);
  }

  async countMembers(query: TScimMemberQuery, options?: TReadOptions): Promise<number> {
    this.log("countMembers", options);
    return this.members(query).length;
  }

  async findMember(
    { orgId, aliasType, membershipId }: { orgId: string; aliasType: UserAliasType; membershipId: string },
    options?: TReadOptions
  ): Promise<TScimMember | null> {
    this.log("findMember", options);
    return this.members({ orgId, aliasType }).find((member) => member.membershipId === membershipId) ?? null;
  }

  async listGroupMembersInOrg(
    { groupId, orgId }: { groupId: string; orgId: string },
    options?: TReadOptions
  ): Promise<TScimGroupMember[]> {
    this.log("listGroupMembersInOrg", options);
    return this.state.groupUsers
      .filter((row) => row.groupId === groupId)
      .flatMap(({ userId }) => {
        const membership = this.state.memberships.find((row) => row.orgId === orgId && row.userId === userId);
        const user = this.user(userId);
        return membership && user
          ? [{ orgMembershipId: membership.id, firstName: user.firstName, lastName: user.lastName }]
          : [];
      });
  }

  async listGroupOrgMemberships(
    { orgId, groupId }: { orgId: string; groupId: string },
    options?: TReadOptions
  ): Promise<TScimOrgMembership[]> {
    this.log("listGroupOrgMemberships", options);
    const userIds = new Set(this.state.groupUsers.filter((row) => row.groupId === groupId).map((row) => row.userId));
    return this.state.memberships
      .filter((row) => row.orgId === orgId && userIds.has(row.userId) && !this.user(row.userId)?.isGhost)
      .map((row) => this.toOrgMembership(row));
  }

  // The doubles of the domains SCIM reads through read this same state, and log their reads here too.
  recordRead(read: TScimDirectoryRead) {
    this.shared.reads.push(read);
  }

  snapshot(): unknown {
    return copyState(this.shared.state);
  }

  restore(snapshot: unknown): void {
    this.shared.state = copyState(snapshot as TScimDirectoryState);
  }

  private log(method: string, options?: TReadOptions) {
    this.shared.reads.push({ method, inTransaction: this.inTransaction, readFrom: options?.readFrom });
  }

  private user(userId: string) {
    return this.state.users.find((row) => row.id === userId);
  }

  private toOrgMembership(row: TScimDirectoryMembership): TScimOrgMembership {
    const user = this.user(row.userId);
    return {
      membershipId: row.id,
      userId: row.userId,
      isInvited: row.status === OrgMembershipStatus.Invited,
      isActive: row.isActive,
      firstName: user?.firstName ?? null,
      lastName: user?.lastName ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    };
  }

  // A root org's non-ghost members, each shown with their newest alias of the type, ordered by membership id.
  private members({ orgId, aliasType, filter }: TScimMemberQuery): TScimMember[] {
    if (this.state.subOrgRoots.has(orgId)) return [];
    const matches = filter ? scimFilter(parse(filter)) : () => true;
    return this.state.memberships
      .filter((row) => row.orgId === orgId)
      .flatMap((row) => {
        const user = this.user(row.userId);
        if (!user || user.isGhost) return [];
        const aliases = this.state.aliases
          .filter((alias) => alias.userId === row.userId && alias.orgId === orgId && alias.aliasType === aliasType)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        const candidate = {
          id: row.id,
          active: row.isActive,
          name: { givenName: user.firstName, familyName: user.lastName },
          email: { value: user.email }
        };
        let matchingAlias: TScimDirectoryAlias | null | undefined = aliases.find((alias) =>
          matches({ ...candidate, userName: alias.externalId })
        );
        if (!aliases.length && matches({ ...candidate, userName: null })) matchingAlias = null;
        if (matchingAlias === undefined) return [];
        return [
          {
            membershipId: row.id,
            userId: row.userId,
            externalId: matchingAlias?.externalId ?? null,
            username: user.username,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            isActive: row.isActive,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt
          }
        ];
      })
      .sort((a, b) => a.membershipId.localeCompare(b.membershipId));
  }
}
