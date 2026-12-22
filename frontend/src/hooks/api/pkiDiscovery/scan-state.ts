import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";

import { apiRequest } from "@app/config/request";

import { getScanStateRefetchInterval, isOwnScanInFlight } from "./polling";
import { pkiDiscoveryKeys, pkiInstallationKeys } from "./queries";
import { PkiDiscoveryScanStatus, TPkiDiscovery, TPkiDiscoveryScanState } from "./types";

// One poll can land between a scan's end and the job's refetch, so a job that still disagrees is read again, but never
// on every poll.
const MAX_REFETCHES_PER_CHANGE = 3;

const signatureOf = ({ inFlightDiscoveryIds, runningDiscoveryIds }: TPkiDiscoveryScanState) =>
  [[...inFlightDiscoveryIds].sort(), [...runningDiscoveryIds].sort()].join("|");

const isOutdated = (discovery: TPkiDiscovery, state: TPkiDiscoveryScanState) => {
  const isInFlight = state.inFlightDiscoveryIds.includes(discovery.id);
  const isShownRunning = discovery.lastScanStatus === PkiDiscoveryScanStatus.Running;
  return (
    isOwnScanInFlight(discovery) !== isInFlight ||
    isShownRunning !== state.runningDiscoveryIds.includes(discovery.id) ||
    discovery.otherScanInFlight !== state.inFlightDiscoveryIds.some((id) => id !== discovery.id)
  );
};

/**
 * Keeps the shown jobs current while scans start and finish. The job, list and installation routes write an audit event
 * for every read, so none of them may have a refetchInterval: this polls the unaudited scan-state route instead, and
 * reads them again only when a scan's state changed.
 */
export const useWatchPkiDiscoveryScans = (projectId: string, shown: TPkiDiscovery[]) => {
  const queryClient = useQueryClient();
  // query-error-handled: a failed poll leaves the shown jobs as they were, and the next poll tries again.
  const { data: state, dataUpdatedAt } = useQuery({
    queryKey: pkiDiscoveryKeys.scanState(projectId),
    queryFn: async () => {
      const { data } = await apiRequest.get<TPkiDiscoveryScanState>(
        "/api/v1/cert-manager/discovery-jobs/scan-state",
        { params: { projectId } }
      );
      return data;
    },
    enabled: Boolean(projectId),
    staleTime: 0,
    refetchInterval: (query) =>
      !(isAxiosError(query.state.error) && query.state.error.response?.status === 403) &&
      getScanStateRefetchInterval(query.state.data, query)
  });

  const latestShown = useRef(shown);
  // Declared before the effect that reads it, so a poll is always compared with the jobs on screen.
  useEffect(() => {
    latestShown.current = shown;
  }, [shown]);
  const lastSignature = useRef<string>(undefined);
  const refetches = useRef(0);

  useEffect(() => {
    if (!state) return;
    const signature = signatureOf(state);
    const isChanged = lastSignature.current !== undefined && lastSignature.current !== signature;
    lastSignature.current = signature;
    const outdated = latestShown.current.some((discovery) => isOutdated(discovery, state));
    if (isChanged || !outdated) refetches.current = 0;
    const refetchJobs = outdated && refetches.current < MAX_REFETCHES_PER_CHANGE;
    if (refetchJobs) {
      refetches.current += 1;
      queryClient.invalidateQueries({ queryKey: pkiDiscoveryKeys.list(projectId) });
      queryClient.invalidateQueries({ queryKey: pkiDiscoveryKeys.details() });
    }
    if (isChanged || (refetchJobs && refetches.current === 1)) {
      queryClient.invalidateQueries({ queryKey: pkiDiscoveryKeys.latestScans() });
      queryClient.invalidateQueries({ queryKey: pkiDiscoveryKeys.scanHistories() });
      queryClient.invalidateQueries({ queryKey: pkiInstallationKeys.list(projectId) });
    }
  }, [state, dataUpdatedAt, projectId, queryClient]);
};
