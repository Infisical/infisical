import type { InfiniteData } from "@tanstack/react-query";

import type {
  TAnnouncementSeenCursor,
  TRecentAnnouncementsResponse
} from "@app/hooks/api/announcement/types";
import type { AuditLog, TGetAuditLogsFilter } from "@app/hooks/api/auditLogs/types";
import type {
  AddIncidentContactDTO,
  DeleteIncidentContactDTO,
  IncidentContact
} from "@app/hooks/api/incidentContacts/types";
import type { TOrgWithSubOrgs } from "@app/hooks/api/organization/queries";
import type {
  Organization,
  TOrgProductStats,
  TOrgSsoSettings,
  UpdateOrgDTO,
  UpdateOrgSsoSettingsDTO
} from "@app/hooks/api/organization/types";
import type { TOrgRole } from "@app/hooks/api/roles/types";

import type { V4Mutation, V4QueryResult } from "../contract";

export type V4InfiniteQueryResult<TPage> = V4QueryResult<InfiniteData<TPage>> & {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => Promise<unknown>;
  refetch: () => Promise<unknown>;
};

export type OrgAdapter = {
  useLogout: V4Mutation<void>;
  useOrganizationsWithSubOrgs: () => V4QueryResult<TOrgWithSubOrgs[]>;
  getSessionToken: () => string;
  useAnnouncements: () => V4QueryResult<TRecentAnnouncementsResponse>;
  useMarkAnnouncementSeen: V4Mutation<string, TAnnouncementSeenCursor>;
  useOrganization: (orgId: string) => V4QueryResult<Organization>;
  useProductStats: (orgId: string) => V4QueryResult<TOrgProductStats>;
  useUpdateOrganization: V4Mutation<UpdateOrgDTO, object>;
  useUpdateSsoSettings: V4Mutation<UpdateOrgSsoSettingsDTO & { orgId: string }, TOrgSsoSettings>;
  useDeleteOrganization: V4Mutation<{ organizationId: string }>;
  useRoles: (
    orgId: string,
    enabled?: boolean
  ) => V4QueryResult<Pick<TOrgRole, "id" | "name" | "slug">[]>;
  useIncidentContacts: (orgId: string) => V4QueryResult<IncidentContact[]>;
  useAddIncidentContact: V4Mutation<AddIncidentContactDTO, object>;
  useDeleteIncidentContact: V4Mutation<DeleteIncidentContactDTO, object>;
  useAuditLogs: (
    filters: TGetAuditLogsFilter,
    projectId: string | null,
    options?: { enabled?: boolean }
  ) => V4InfiniteQueryResult<AuditLog[]>;
};
