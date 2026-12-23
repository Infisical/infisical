import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";

import { apiRequest } from "@app/config/request";

import { pkiInstallationKeys } from "./queries";
import { TPkiInstallation, TPkiInstallationRescanState, TPkiRescanNoResultReason } from "./types";

const RESCAN_POLL_MS = 3000;
const RESCAN_WATCH_LIMIT_MS = 2 * 60 * 1000;

const isGone = (error: unknown) =>
  isAxiosError(error) && [403, 404].includes(error.response?.status ?? 0);

/**
 * Returns a function that follows the rescan a saved keystore password starts, and reads the installation and the lists
 * again once it is done. It polls the unaudited rescan-state route, because reading an installation writes an audit
 * event. `onNoResult` runs when the rescan ends without saving a result, or still hasn't finished after two minutes;
 * nothing is followed after that.
 */
export const useWatchPkiInstallationRescan = (
  projectId: string,
  onNoResult: (installation: TPkiInstallation, reason: TPkiRescanNoResultReason) => void
) => {
  const queryClient = useQueryClient();
  const latestOnNoResult = useRef(onNoResult);
  useEffect(() => {
    latestOnNoResult.current = onNoResult;
  }, [onNoResult]);
  const watches = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const active = watches.current;
    return () => {
      active.forEach((watch) => watch.abort());
      active.clear();
    };
  }, []);

  return useCallback(
    (saved: TPkiInstallation) => {
      if (saved.isRescanQueued === false) return;
      const before = saved.metadata?.lastCheckedAt ?? null;
      const endsAt = Date.now() + RESCAN_WATCH_LIMIT_MS;
      const watch = new AbortController();
      watches.current.get(saved.id)?.abort();
      watches.current.set(saved.id, watch);

      const finish = () => {
        watches.current.delete(saved.id);
        queryClient.invalidateQueries({ queryKey: pkiInstallationKeys.installation(saved.id) });
        queryClient.invalidateQueries({ queryKey: pkiInstallationKeys.list(projectId) });
      };
      const poll = async () => {
        if (watch.signal.aborted) return;
        let isDone = false;
        let hasStopped = false;
        try {
          const { data } = await apiRequest.get<TPkiInstallationRescanState>(
            `/api/v1/cert-manager/installations/${saved.id}/rescan-state`
          );
          isDone = !data.isRescanInFlight;
          hasStopped = isDone && data.lastCheckedAt === before;
        } catch (error) {
          isDone = isGone(error);
        }
        if (watch.signal.aborted) return;
        if (isDone) {
          finish();
          if (hasStopped) latestOnNoResult.current(saved, "stopped");
          return;
        }
        if (Date.now() >= endsAt) {
          watches.current.delete(saved.id);
          latestOnNoResult.current(saved, "unfinished");
          return;
        }
        setTimeout(poll, RESCAN_POLL_MS);
      };
      setTimeout(poll, RESCAN_POLL_MS);
    },
    [projectId, queryClient]
  );
};
