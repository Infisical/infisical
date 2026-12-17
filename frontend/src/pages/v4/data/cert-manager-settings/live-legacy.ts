import { useQueryClient } from "@tanstack/react-query";

import { useDeletePkiAlert, useUpdatePkiAlert } from "@app/hooks/api/pkiAlerts/mutations";
import { useDeletePkiAlertV2 } from "@app/hooks/api/pkiAlertsV2/mutations";
import { useGetPkiAlertsV2 } from "@app/hooks/api/pkiAlertsV2/queries";
import {
  useDeletePkiCollection,
  useRemoveItemFromPkiCollection
} from "@app/hooks/api/pkiCollections/mutations";
import { useListPkiCollectionItems } from "@app/hooks/api/pkiCollections/queries";
import {
  useListWorkspacePkiAlerts,
  useListWorkspacePkiCollections
} from "@app/hooks/api/projects/queries";
import { projectKeys } from "@app/hooks/api/projects/query-keys";

import type { CertManagerLegacyAlertsAdapter } from "./contract-legacy";

export const legacyLive: CertManagerLegacyAlertsAdapter = {
  useUnscopedLegacyAlerts: (projectId) => {
    const query = useGetPkiAlertsV2({ limit: 100 }, { enabled: Boolean(projectId) });
    return {
      data: query.data?.alerts.filter((alert) => !alert.applicationId),
      isPending: query.isPending,
      error: query.error
    };
  },
  useDeleteUnscopedLegacyAlert: useDeletePkiAlertV2,
  useCollectionAlerts: (projectId) => {
    const query = useListWorkspacePkiAlerts({ projectId });
    return { data: query.data?.alerts, isPending: query.isPending, error: query.error };
  },
  useUpdateCollectionAlert: useUpdatePkiAlert,
  useDeleteCollectionAlert: useDeletePkiAlert,
  useCollections: (projectId) => {
    const query = useListWorkspacePkiCollections({ projectId });
    return { data: query.data?.collections, isPending: query.isPending, error: query.error };
  },
  useDeleteCollection: () => {
    const queryClient = useQueryClient();
    const mutation = useDeletePkiCollection();
    return {
      isPending: mutation.isPending,
      mutateAsync: async (dto) => {
        const collection = await mutation.mutateAsync(dto);
        await queryClient.invalidateQueries({
          queryKey: projectKeys.getProjectPkiAlerts(collection.projectId)
        });
        return collection;
      }
    };
  },
  useCollectionItems: useListPkiCollectionItems,
  useRemoveCollectionItem: useRemoveItemFromPkiCollection
};
