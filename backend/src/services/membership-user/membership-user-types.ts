import { AccessScopeData, TemporaryPermissionMode } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";

// No scope has write guards here: project writes are decided by Projects (projectMembershipService), org updates and
// removals by Organizations, and org invitations by Org Management (InvitationService).
export interface TMembershipUserScopeReadFactory {
  onListMembershipUserGuard: (arg: TListMembershipUserDTO) => Promise<void>;
  onGetMembershipUserByUserIdGuard: (arg: TGetMembershipUserByUserIdDTO) => Promise<void>;
  getScopeField: (scope: AccessScopeData) => { key: "orgId" | "projectId"; value: string };
  getScopeDatabaseFields: (scope: AccessScopeData) => {
    scopeOrgId: string;
    scopeProjectId?: string | null;
  };
  isCustomRole: (role: string) => boolean;
}

export interface TProjectMembershipUserScopeFactory extends TMembershipUserScopeReadFactory {
  onCreateMembershipComplete: (
    arg: TCreateMembershipUserDTO,
    newMembers: { id: string; email?: string | null }[]
  ) => Promise<{ signUpTokens: { email: string; link: string }[] }>;
}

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
