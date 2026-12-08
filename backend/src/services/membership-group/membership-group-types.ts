import { AccessScopeData, TemporaryPermissionMode } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { OrderByDirection } from "@app/lib/types";

export enum OrgGroupsOrderBy {
  Name = "name",
  Slug = "slug",
  Role = "role"
}

// Project reads only. Projects (projectMembershipService) and Organizations decide the writes.
export interface TMembershipGroupScopeReadFactory {
  onListMembershipGroupGuard: (arg: TListMembershipGroupDTO) => Promise<void>;
  onGetMembershipGroupByGroupIdGuard: (arg: TGetMembershipGroupByGroupIdDTO) => Promise<void>;
}

export type TCreateMembershipGroupDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  data: {
    groupId: string;
    roles: {
      role: string;
      isTemporary: boolean;
      temporaryMode?: TemporaryPermissionMode.Relative;
      temporaryRange?: string;
      temporaryAccessStartTime?: string;
    }[];
  };
};

export type TUpdateMembershipGroupDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  selector: {
    groupId: string;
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

export type TListMembershipGroupDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  data: {
    limit?: number;
    offset?: number;
    search?: string;
    roles?: string[];
    orderBy?: OrgGroupsOrderBy;
    orderDirection?: OrderByDirection;
  };
};

export type TDeleteMembershipGroupDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  selector: {
    groupId: string;
  };
};

export type TGetMembershipGroupByGroupIdDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  selector: {
    groupId: string;
  };
};
