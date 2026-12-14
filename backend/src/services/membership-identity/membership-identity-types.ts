import { AccessScopeData, TemporaryPermissionMode } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";

// Reads only. orgIdentityMembershipService and projectMembershipService decide the writes.
export interface TMembershipIdentityScopeFactory {
  onListMembershipIdentityGuard: (arg: TListMembershipIdentityDTO) => Promise<(arg: { identityId: string }) => boolean>;
  onGetMembershipIdentityByIdentityIdGuard: (arg: TGetMembershipIdentityByIdentityIdDTO) => Promise<void>;
}

export type TCreateMembershipIdentityDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  data: {
    identityId: string;
    roles: {
      role: string;
      isTemporary: boolean;
      temporaryMode?: TemporaryPermissionMode.Relative;
      temporaryRange?: string;
      temporaryAccessStartTime?: string;
    }[];
  };
};

export type TUpdateMembershipIdentityDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  selector: {
    identityId: string;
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

export type TListMembershipIdentityDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  data: {
    limit?: number;
    offset?: number;
    identityName?: string;
    roles?: string[];
  };
};

export type TDeleteMembershipIdentityDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  selector: {
    identityId: string;
  };
};

export type TGetMembershipIdentityByIdentityIdDTO = {
  actor: TActorContext;
  scopeData: AccessScopeData;
  selector: {
    identityId: string;
  };
};
