import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";

import { getScanStateRefetchInterval, isOwnScanInFlight } from "./polling";
import { fetchPkiDiscoveryScanState, pkiDiscoveryKeys, pkiInstallationKeys } from "./queries";
import { PkiDiscoveryScanStatus, TPkiDiscovery, TPkiDiscoveryScanState } from "./types";

// One poll can land between a scan's end and the job's refetch, so a job that still disagrees is read again, but never
// on every poll.
const MAX_REFETCHES_PER_CHANGE = 3;

// lastFinishedScan shows a scan that started and ended between two polls, which leaves both lists as they were.
const signatureOf = ({
  inFlightDiscoveryIds,
  runningDiscoveryIds,
  lastFinishedScan
}: TPkiDiscoveryScanState) =>
  [[...inFlightDiscoveryIds].sort(), [...runningDiscoveryIds].sort(), lastFinishedScan].join("|");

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
    queryFn: () => fetchPkiDiscoveryScanState(projectId),
    enabled: Boolean(projectId),
    staleTime: 0,
    refetchInterval: (query) =>
      !(isAxiosError(query.state.error) && query.state.error.response?.status === 403) &&
      getScanStateRefetchInterval(query.state.data, query)
  });

  const latestShown = useRef(shown);
  // The first scan state failed to load or came late, so the shown jobs can be older than the one that arrives next.
  const isShownWithoutState = useRef(false);
  // Declared before the effect that reads it, so a poll is always compared with the jobs on screen.
  useEffect(() => {
    latestShown.current = shown;
    if (!state && shown.length) isShownWithoutState.current = true;
  }, [shown, state]);
  const previous = useRef<TPkiDiscoveryScanState>(undefined);
  const refetches = useRef(0);

  useEffect(() => {
    if (!state) return;
    const last = previous.current;
    const isLate = !last && isShownWithoutState.current;
    const isChanged = isLate || Boolean(last && signatureOf(last) !== signatureOf(state));
    const isScanFinished =
      isLate || Boolean(last && last.lastFinishedScan !== state.lastFinishedScan);
    previous.current = state;
    const outdated = latestShown.current.some((discovery) => isOutdated(discovery, state));
    if (isChanged || !outdated) refetches.current = 0;
    const refetchJobs =
      isScanFinished || (outdated && refetches.current < MAX_REFETCHES_PER_CHANGE);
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
