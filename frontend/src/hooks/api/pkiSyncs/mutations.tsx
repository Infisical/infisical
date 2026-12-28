import { useMutation, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { alertKeys } from "@app/hooks/api/alerts/queries";
import { PkiSync, PkiSyncStatus } from "@app/hooks/api/pkiSyncs/enums";
import { pkiSyncKeys } from "@app/hooks/api/pkiSyncs/queries";
import {
  TCreatePkiSyncDTO,
  TDeletePkiSyncDTO,
  TPkiSync,
  TPkiSyncFilterPreview,
  TPkiSyncFilters,
  TPkiSyncHealthCheckResult,
  TTriggerPkiSyncImportCertificatesDTO,
  TTriggerPkiSyncRemoveCertificatesDTO,
  TTriggerPkiSyncSyncCertificatesDTO,
  TUpdatePkiSyncDTO
} from "@app/hooks/api/pkiSyncs/types";
import { ApiErrorTypes } from "@app/hooks/api/types";

const PICKUP_BRIDGE_MS = 2000;
const PICKUP_BRIDGE_ATTEMPTS = 8;

const bridgeUntilPickedUp = (invalidate: () => void) => {
  let attempts = 0;
  const tick = () => {
    invalidate();
    attempts += 1;
    if (attempts < PICKUP_BRIDGE_ATTEMPTS) setTimeout(tick, PICKUP_BRIDGE_MS);
  };
  setTimeout(tick, PICKUP_BRIDGE_MS);
};

export const useCreatePkiSync = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ destination, ...params }: TCreatePkiSyncDTO) => {
      const { data } = await apiRequest.post<TPkiSync>(
        `/api/v1/cert-manager/syncs/${destination}`,
        params
      );

      return data;
    },
    onSuccess: (_, { projectId }) =>
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) })
  });
};

export const useUpdatePkiSync = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ syncId, projectId, destination, ...params }: TUpdatePkiSyncDTO) => {
      const { data } = await apiRequest.patch<TPkiSync>(
        `/api/v1/cert-manager/syncs/${destination}/${syncId}`,
        params,
        { params: { projectId } }
      );

      return data;
    },
    onSuccess: (_, { syncId, projectId }) => {
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) });
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.certificates(syncId) });
      queryClient.invalidateQueries({ queryKey: alertKeys.all });
    }
  });
};

export const useDeletePkiSync = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ syncId, projectId, destination }: TDeletePkiSyncDTO) => {
      const { data } = await apiRequest.delete(
        `/api/v1/cert-manager/syncs/${destination}/${syncId}`,
        {
          params: { projectId }
        }
      );

      return data;
    },
    onSuccess: (_, { syncId, projectId }) => {
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) });
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
      queryClient.invalidateQueries({ queryKey: alertKeys.all });
    }
  });
};

export const useTestPkiSyncHealthCheck = () => {
  return useMutation({
    meta: { handledErrorCodes: [ApiErrorTypes.BadRequestError] },
    mutationFn: async ({
      destination,
      connectionId,
      applicationId,
      syncId,
      certificateIds,
      filters,
      destinationConfig,
      syncOptions
    }: {
      destination: PkiSync;
      connectionId: string;
      applicationId?: string;
      syncId?: string;
      certificateIds?: string[];
      filters?: TPkiSyncFilters | null;
      destinationConfig: Record<string, unknown>;
      syncOptions: Record<string, unknown>;
    }) => {
      const { data } = await apiRequest.post<{ healthCheck: TPkiSyncHealthCheckResult }>(
        `/api/v1/cert-manager/syncs/${destination}/test-health-check`,
        {
          connectionId,
          applicationId,
          syncId,
          certificateIds,
          filters,
          destinationConfig,
          syncOptions
        }
      );

      return data.healthCheck;
    }
  });
};

export const useRunPkiSyncHealthCheck = () => {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { handledErrorCodes: [ApiErrorTypes.BadRequestError] },
    mutationFn: async ({
      syncId,
      destination
    }: {
      syncId: string;
      destination: PkiSync;
      projectId: string;
    }) => {
      const { data } = await apiRequest.post<{ healthCheck: TPkiSyncHealthCheckResult }>(
        `/api/v1/cert-manager/syncs/${destination}/${syncId}/run-health-check`
      );

      return data.healthCheck;
    },
    onSuccess: (_, { syncId, projectId }) => {
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) });
      bridgeUntilPickedUp(() => {
        queryClient.invalidateQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
        queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) });
      });
    }
  });
};

export const useTriggerPkiSyncSyncCertificates = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ syncId, destination }: TTriggerPkiSyncSyncCertificatesDTO) => {
      const { data } = await apiRequest.post(
        `/api/v1/cert-manager/syncs/${destination}/${syncId}/sync`
      );

      return data;
    },
    onMutate: async ({ syncId, projectId }) => {
      await queryClient.cancelQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
      await queryClient.cancelQueries({ queryKey: pkiSyncKeys.list(projectId) });

      const previousPkiSync = queryClient.getQueryData(pkiSyncKeys.byId(syncId, projectId));

      if (previousPkiSync) {
        queryClient.setQueryData(pkiSyncKeys.byId(syncId, projectId), {
          ...previousPkiSync,
          syncStatus: PkiSyncStatus.Pending
        });
      }

      return { previousPkiSync };
    },
    onSuccess: (_, { syncId, projectId }) => {
      const currentData = queryClient.getQueryData(pkiSyncKeys.byId(syncId, projectId));
      if (currentData) {
        queryClient.setQueryData(pkiSyncKeys.byId(syncId, projectId), {
          ...currentData,
          syncStatus: PkiSyncStatus.Pending
        });
      }

      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) });
      bridgeUntilPickedUp(() => {
        queryClient.invalidateQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
        queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) });
      });
    },
    onError: (_, { syncId, projectId }, context) => {
      if (context?.previousPkiSync) {
        queryClient.setQueryData(pkiSyncKeys.byId(syncId, projectId), context.previousPkiSync);
      }
    }
  });
};

export const useTriggerPkiSyncImportCertificates = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ syncId, destination }: TTriggerPkiSyncImportCertificatesDTO) => {
      const { data } = await apiRequest.post(
        `/api/v1/cert-manager/syncs/${destination}/${syncId}/import`
      );

      return data;
    },
    onMutate: async ({ syncId, projectId }) => {
      await queryClient.cancelQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
      await queryClient.cancelQueries({ queryKey: pkiSyncKeys.list(projectId) });

      const previousPkiSync = queryClient.getQueryData(pkiSyncKeys.byId(syncId, projectId));

      if (previousPkiSync) {
        queryClient.setQueryData(pkiSyncKeys.byId(syncId, projectId), {
          ...previousPkiSync,
          importStatus: PkiSyncStatus.Pending
        });
      }

      return { previousPkiSync };
    },
    onSuccess: (_, { syncId, projectId }) => {
      const currentData = queryClient.getQueryData(pkiSyncKeys.byId(syncId, projectId));
      if (currentData) {
        queryClient.setQueryData(pkiSyncKeys.byId(syncId, projectId), {
          ...currentData,
          importStatus: PkiSyncStatus.Pending
        });
      }

      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) });
      bridgeUntilPickedUp(() => {
        queryClient.invalidateQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
        queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) });
      });
    },
    onError: (_, { syncId, projectId }, context) => {
      if (context?.previousPkiSync) {
        queryClient.setQueryData(pkiSyncKeys.byId(syncId, projectId), context.previousPkiSync);
      }
    }
  });
};

export const useTriggerPkiSyncRemoveCertificates = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      syncId,
      destination,
      removalOptions
    }: TTriggerPkiSyncRemoveCertificatesDTO) => {
      const { data } = await apiRequest.post(
        `/api/v1/cert-manager/syncs/${destination}/${syncId}/remove-certificates`,
        removalOptions ? { removalOptions } : undefined
      );

      return data;
    },
    onMutate: async ({ syncId, projectId }) => {
      await queryClient.cancelQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
      await queryClient.cancelQueries({ queryKey: pkiSyncKeys.list(projectId) });

      const previousPkiSync = queryClient.getQueryData(pkiSyncKeys.byId(syncId, projectId));

      if (previousPkiSync) {
        queryClient.setQueryData(pkiSyncKeys.byId(syncId, projectId), {
          ...previousPkiSync,
          removeStatus: PkiSyncStatus.Pending
        });
      }

      return { previousPkiSync };
    },
    onSuccess: (_, { syncId, projectId }) => {
      const currentData = queryClient.getQueryData(pkiSyncKeys.byId(syncId, projectId));
      if (currentData) {
        queryClient.setQueryData(pkiSyncKeys.byId(syncId, projectId), {
          ...currentData,
          removeStatus: PkiSyncStatus.Pending
        });
      }

      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) });
      bridgeUntilPickedUp(() => {
        queryClient.invalidateQueries({ queryKey: pkiSyncKeys.byId(syncId, projectId) });
        queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) });
      });
    },
    onError: (_, { syncId, projectId }, context) => {
      if (context?.previousPkiSync) {
        queryClient.setQueryData(pkiSyncKeys.byId(syncId, projectId), context.previousPkiSync);
      }
    }
  });
};

export const usePreviewPkiSyncFilters = () => {
  return useMutation({
    mutationFn: async ({
      pkiSyncId,
      filters
    }: {
      pkiSyncId: string;
      filters?: TPkiSyncFilters | null;
    }) => {
      const { data } = await apiRequest.post<TPkiSyncFilterPreview>(
        "/api/v1/cert-manager/syncs/certificates/search",
        { pkiSyncId, filters: filters ?? null }
      );

      return data;
    }
  });
};

export const useAddCertificatesToPkiSync = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      pkiSyncId,
      certificateIds
    }: {
      pkiSyncId: string;
      certificateIds: string[];
    }) => {
      const { data } = await apiRequest.post(
        `/api/v1/cert-manager/syncs/${pkiSyncId}/certificates`,
        {
          certificateIds
        }
      );

      return data;
    },
    onSuccess: (_, { pkiSyncId }) => {
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.certificates(pkiSyncId) });
    }
  });
};

export const useRemoveCertificatesFromPkiSync = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      pkiSyncId,
      certificateIds
    }: {
      pkiSyncId: string;
      certificateIds: string[];
    }) => {
      const { data } = await apiRequest.delete(
        `/api/v1/cert-manager/syncs/${pkiSyncId}/certificates`,
        {
          data: { certificateIds }
        }
      );

      return data;
    },
    onSuccess: (_, { pkiSyncId }) => {
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.certificates(pkiSyncId) });
    }
  });
};

export const useSetCertificateAsDefault = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      pkiSyncId,
      certificateId,
      destination
    }: {
      pkiSyncId: string;
      certificateId: string;
      destination: string;
    }) => {
      const { data } = await apiRequest.post<{ message: string }>(
        `/api/v1/cert-manager/syncs/${destination}/${pkiSyncId}/certificates/default`,
        { certificateId }
      );

      return data;
    },
    onSuccess: (_, { pkiSyncId }) => {
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.certificates(pkiSyncId) });
    }
  });
};

export const useClearDefaultCertificate = () => {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ pkiSyncId, destination }: { pkiSyncId: string; destination: string }) => {
      const { data } = await apiRequest.delete<{ message: string }>(
        `/api/v1/cert-manager/syncs/${destination}/${pkiSyncId}/certificates/default`
      );

      return data;
    },
    onSuccess: (_, { pkiSyncId }) => {
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.certificates(pkiSyncId) });
    }
  });
};
