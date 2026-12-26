import { useCallback, useRef } from "react";
import { QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import axios from "axios";

import { createNotification } from "@app/components/notifications";
import { apiRequest } from "@app/config/request";

import { gatewayPoolsQueryKeys } from "../gateway-pools/queries";
import { withManualScanTime } from "./manual-scan";
import { pkiDiscoveryKeys, pkiInstallationKeys } from "./queries";
import {
  TCreatePkiDiscoveryDTO,
  TDeletePkiDiscoveryDTO,
  TDeletePkiInstallationDTO,
  TListPkiDiscoveriesResponse,
  TPkiDiscovery,
  TPkiDiscoveryScanState,
  TPkiInstallation,
  TTriggerPkiDiscoveryScanDTO,
  TTriggerPkiDiscoveryScanResponse,
  TUpdatePkiDiscoveryDTO,
  TUpdatePkiInstallationDTO
} from "./types";

const updateCachedDiscoveries = (
  queryClient: QueryClient,
  { discoveryId, projectId }: { discoveryId: string; projectId: string },
  update: (discovery: TPkiDiscovery) => TPkiDiscovery
) => {
  queryClient.setQueryData<TPkiDiscovery>(pkiDiscoveryKeys.discovery(discoveryId), (old) =>
    old ? update(old) : old
  );
  queryClient.setQueriesData<TListPkiDiscoveriesResponse>(
    { queryKey: pkiDiscoveryKeys.list(projectId) },
    (old) =>
      old?.discoveries
        ? { ...old, discoveries: old.discoveries.map((discovery) => update(discovery)) }
        : old
  );
};

const refetchDiscovery = (
  queryClient: QueryClient,
  { discoveryId, projectId }: { discoveryId: string; projectId: string }
) =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: pkiDiscoveryKeys.discovery(discoveryId) }),
    queryClient.invalidateQueries({ queryKey: pkiDiscoveryKeys.list(projectId) })
  ]);

const refetchAfterRefusal = (queryClient: QueryClient, discoveryId: string) => {
  queryClient.invalidateQueries({ queryKey: [...pkiDiscoveryKeys.all, "list"] });
  queryClient.invalidateQueries({ queryKey: pkiDiscoveryKeys.discovery(discoveryId) });
};

const isRefusedWith = (error: unknown, ...statuses: number[]) =>
  axios.isAxiosError(error) && statuses.includes(error.response?.status ?? 0);

export const useCreatePkiDiscovery = () => {
  const queryClient = useQueryClient();
  return useMutation<TPkiDiscovery, object, TCreatePkiDiscoveryDTO>({
    mutationFn: async (body) => {
      const { data } = await apiRequest.post<TPkiDiscovery>(
        "/api/v1/cert-manager/discovery-jobs",
        body
      );
      return data;
    },
    onSuccess: (_, { projectId }) => {
      queryClient.invalidateQueries({ queryKey: pkiDiscoveryKeys.list(projectId) });
      queryClient.invalidateQueries({ queryKey: gatewayPoolsQueryKeys.allKey() });
      createNotification({
        text: "Successfully created discovery job",
        type: "success"
      });
    }
  });
};

export const useUpdatePkiDiscovery = () => {
  const queryClient = useQueryClient();
  return useMutation<TPkiDiscovery, object, TUpdatePkiDiscoveryDTO>({
    mutationFn: async ({ discoveryId, ...body }) => {
      const { data } = await apiRequest.patch<TPkiDiscovery>(
        `/api/v1/cert-manager/discovery-jobs/${discoveryId}`,
        body
      );
      return withManualScanTime(data);
    },
    // The response carries the new editVersion, so an Edit reopened before the refetch lands doesn't send the old one.
    // Pods of the previous release leave out connections. Caching their editVersion would let that Edit save the old
    // connections over the new ones, so the cached job stays as it was and the server refuses the stale save.
    onSuccess: (saved) => {
      if (saved.connections)
        updateCachedDiscoveries(
          queryClient,
          { discoveryId: saved.id, projectId: saved.projectId },
          (discovery) => (discovery.id === saved.id ? { ...discovery, ...saved } : discovery)
        );
      queryClient.invalidateQueries({ queryKey: pkiDiscoveryKeys.list(saved.projectId) });
      queryClient.invalidateQueries({ queryKey: pkiDiscoveryKeys.discovery(saved.id) });
      queryClient.invalidateQueries({ queryKey: gatewayPoolsQueryKeys.allKey() });
      createNotification({
        text: "Successfully updated discovery job",
        type: "success"
      });
    },
    // A 409 means the job changed since the form loaded it, and a 404 that it was deleted.
    onError: (error, { discoveryId }) => {
      if (isRefusedWith(error, 404, 409)) refetchAfterRefusal(queryClient, discoveryId);
    }
  });
};

export const useDeletePkiDiscovery = () => {
  const queryClient = useQueryClient();
  return useMutation<TPkiDiscovery, object, TDeletePkiDiscoveryDTO>({
    mutationFn: async ({ discoveryId }) => {
      const { data } = await apiRequest.delete<TPkiDiscovery>(
        `/api/v1/cert-manager/discovery-jobs/${discoveryId}`
      );
      return data;
    },
    onSuccess: (discovery) => {
      queryClient.invalidateQueries({ queryKey: pkiDiscoveryKeys.list(discovery.projectId) });
      // Refetching the deleted job would turn its page into "not found" before the page goes back to the list.
      queryClient.invalidateQueries({
        queryKey: pkiDiscoveryKeys.discovery(discovery.id),
        refetchType: "none"
      });
      queryClient.invalidateQueries({ queryKey: gatewayPoolsQueryKeys.allKey() });
      createNotification({
        text: "Successfully deleted discovery job",
        type: "success"
      });
    },
    onError: (error, { discoveryId }) => {
      if (isRefusedWith(error, 404)) refetchAfterRefusal(queryClient, discoveryId);
    }
  });
};

export const useTriggerPkiDiscoveryScan = () => {
  const queryClient = useQueryClient();
  const inFlight = useRef(false);
  const {
    mutate: _unguarded,
    mutateAsync,
    ...mutation
  } = useMutation<
    TTriggerPkiDiscoveryScanResponse,
    object,
    TTriggerPkiDiscoveryScanDTO & { projectId: string }
  >({
    mutationFn: async ({ discoveryId }) => {
      const { data } = await apiRequest.post<TTriggerPkiDiscoveryScanResponse>(
        `/api/v1/cert-manager/discovery-jobs/${discoveryId}/scan`
      );
      return data;
    },
    // The queued scan is written into the cache first, so a refetch that fails or reads a lagging replica still
    // shows it, and the scan-state poll follows it at once. Its runs and installations are read again when that poll
    // sees the scan change. Returning the refetches keeps the mutation pending until they land, so Run scan
    // can't be clicked again in between and refused for the scan this click just queued.
    onSuccess: (_, { discoveryId, projectId }) => {
      updateCachedDiscoveries(queryClient, { discoveryId, projectId }, (discovery) =>
        discovery.id === discoveryId
          ? { ...discovery, scanInFlight: true }
          : { ...discovery, otherScanInFlight: true }
      );
      queryClient.setQueryData<TPkiDiscoveryScanState>(
        pkiDiscoveryKeys.scanState(projectId),
        (old) =>
          old && {
            ...old,
            inFlightDiscoveryIds: [...new Set([...old.inFlightDiscoveryIds, discoveryId])]
          }
      );
      createNotification({
        text: "Scan triggered successfully",
        type: "success"
      });
      return refetchDiscovery(queryClient, { discoveryId, projectId });
    },
    // A refusal means the cached state was wrong (another scan started, or completed on another screen), so
    // refetch before the error reaches the button, which then shows the server's reason.
    onError: (_, variables) => refetchDiscovery(queryClient, variables)
  });

  // isPending only disables Run scan after a rerender, so a second click landing first would send a second POST that
  // the server refuses for the scan the first click just queued. The ref is set in the click itself, and a second
  // click resolves with nothing at once, so only the first click's handler reports the outcome.
  const guardedMutateAsync = useCallback(
    async (
      variables: TTriggerPkiDiscoveryScanDTO & { projectId: string }
    ): Promise<TTriggerPkiDiscoveryScanResponse | undefined> => {
      if (inFlight.current) return undefined;
      inFlight.current = true;
      try {
        return await mutateAsync(variables);
      } finally {
        inFlight.current = false;
      }
    },
    [mutateAsync]
  );

  return { ...mutation, mutateAsync: guardedMutateAsync };
};

export const useUpdatePkiInstallation = () => {
  const queryClient = useQueryClient();
  return useMutation<TPkiInstallation, object, TUpdatePkiInstallationDTO & { projectId: string }>({
    mutationFn: async ({ installationId, ...body }) => {
      const { data } = await apiRequest.patch<TPkiInstallation>(
        `/api/v1/cert-manager/installations/${installationId}`,
        body
      );
      return data;
    },
    onSuccess: (installation, { projectId, keystorePassword }) => {
      queryClient.invalidateQueries({ queryKey: pkiInstallationKeys.list(projectId) });
      queryClient.invalidateQueries({
        queryKey: pkiInstallationKeys.installation(installation.id)
      });
      if (installation.isRescanQueued === false) {
        createNotification({
          text: "The password was saved, but this file couldn't be rescanned. Save the password again or run its discovery job.",
          type: "warning"
        });
        return;
      }
      createNotification({
        text:
          keystorePassword === undefined
            ? "Successfully updated installation"
            : "Password saved. Rescanning this file.",
        type: "success"
      });
    }
  });
};

export const useDeletePkiInstallation = () => {
  const queryClient = useQueryClient();
  return useMutation<TPkiInstallation, object, TDeletePkiInstallationDTO & { projectId: string }>({
    mutationFn: async ({ installationId }) => {
      const { data } = await apiRequest.delete<TPkiInstallation>(
        `/api/v1/cert-manager/installations/${installationId}`
      );
      return data;
    },
    onSuccess: (installation, { projectId }) => {
      queryClient.invalidateQueries({ queryKey: pkiInstallationKeys.list(projectId) });
      queryClient.invalidateQueries({
        queryKey: pkiInstallationKeys.installation(installation.id)
      });
      createNotification({
        text: "Successfully deleted installation",
        type: "success"
      });
    }
  });
};
