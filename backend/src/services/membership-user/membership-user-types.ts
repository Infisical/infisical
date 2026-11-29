import { Knex } from "knex";

import { AccessScopeData, TemporaryPermissionMode } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";

// What every scope answers: reads and the follow-up to a create. Project writes are decided by Projects
// (projectMembershipService), so only the org scope has write guards.
export interface TMembershipUserScopeReadFactory {
  onCreateMembershipComplete: (
    arg: TCreateMembershipUserDTO,
    newMembers: { id: string; email?: string | null }[]
  ) => Promise<{ signUpTokens: { email: string; link: string }[] }>;
  onListMembershipUserGuard: (arg: TListMembershipUserDTO) => Promise<void>;
  onGetMembershipUserByUserIdGuard: (arg: TGetMembershipUserByUserIdDTO) => Promise<void>;
  getScopeField: (scope: AccessScopeData) => { key: "orgId" | "projectId"; value: string };
  getScopeDatabaseFields: (scope: AccessScopeData) => {
    scopeOrgId: string;
    scopeProjectId?: string | null;
  };
  isCustomRole: (role: string) => boolean;
}

export interface TMembershipUserScopeFactory extends TMembershipUserScopeReadFactory {
  onCreateMembershipUserGuard: (
    arg: TCreateMembershipUserDTO,
    newMembers: { id: string; email?: string | null }[],
    newUserEmails: string[]
  ) => Promise<void>;
  onCreateMembershipReserve?: (
    arg: TCreateMembershipUserDTO,
    newMemberCount: number
  ) => Promise<TMembershipReservation | undefined>;
  onUpdateMembershipUserGuard: (arg: TUpdateMembershipUserDTO) => Promise<void>;
  onDeleteMembershipUserGuard: (arg: TDeleteMembershipUserDTO) => Promise<void>;
}

export type TMembershipReservation = {
  release: (count?: number) => Promise<void>;
  checkInTransaction: (tx: Knex) => Promise<void>;
};

export type TCreateMembershipUserDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  data: {
    usernames: string[];
    roles: {
      role: string;
      isTemporary: boolean;
      temporaryMode?: TemporaryPermissionMode.Relative;
      temporaryRange?: string;
      temporaryAccessStartTime?: string;
    }[];
    // Org scope only: users already grantable in the org count as members, so a project invite doesn't turn
    // a group-only user into a direct org member.
    skipUsersWithOrgAccess?: boolean;
  };
};

export type TUpdateMembershipUserDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  selector: {
    userId: string;
  };
  data: {
    isActive?: boolean;
    metadata?: { key: string; value: string }[];
    roles: {
      role: string;
      isTemporary: boolean;
      temporaryMode?: TemporaryPermissionMode.Relative;
      temporaryRange?: string;
      temporaryAccessStartTime?: string;
    }[];
  };
};

export type TListMembershipUserDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  data: {
    limit?: number;
    offset?: number;
    username?: string;
    roles?: string[];
  };
};

export type TDeleteMembershipUserDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  selector: {
    userId: string;
  };
};

export type TGetMembershipUserByUserIdDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  selector: {
    userId: string;
  };
};

export type TListAvailableUsersDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
};
