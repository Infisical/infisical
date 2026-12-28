import type { TPkiAlert, TUpdatePkiAlertDTO } from "@app/hooks/api/pkiAlerts/types";
import type { TPkiAlertV2 } from "@app/hooks/api/pkiAlertsV2/types";
import type {
  TPkiCollection,
  TPkiCollectionItem,
  TRemoveItemFromPkiCollectionDTO
} from "@app/hooks/api/pkiCollections/types";

import type { V4Mutation, V4QueryResult } from "../contract";

export type TLegacyCollectionItem = TPkiCollectionItem & {
  notBefore: string;
  notAfter: string;
  friendlyName: string;
};

export type CertManagerLegacyAlertsAdapter = {
  useUnscopedLegacyAlerts: (projectId: string) => V4QueryResult<TPkiAlertV2[]>;
  useDeleteUnscopedLegacyAlert: V4Mutation<{ alertId: string }, unknown>;
  useCollectionAlerts: (projectId: string) => V4QueryResult<TPkiAlert[]>;
  useUpdateCollectionAlert: V4Mutation<TUpdatePkiAlertDTO, TPkiAlert>;
  useDeleteCollectionAlert: V4Mutation<{ alertId: string }, unknown>;
  useCollections: (projectId: string) => V4QueryResult<TPkiCollection[]>;
  useDeleteCollection: V4Mutation<{ collectionId: string }, unknown>;
  useCollectionItems: (dto: {
    collectionId: string;
    offset: number;
    limit: number;
  }) => V4QueryResult<{ collectionItems: TLegacyCollectionItem[]; totalCount: number }>;
  useRemoveCollectionItem: V4Mutation<TRemoveItemFromPkiCollectionDTO, unknown>;
};
