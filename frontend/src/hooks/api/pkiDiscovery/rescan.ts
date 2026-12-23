import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";

import { apiRequest } from "@app/config/request";

import { pkiInstallationKeys } from "./queries";
import { TPkiInstallation, TPkiInstallationRescanState } from "./types";

const RESCAN_POLL_MS = 3000;
const RESCAN_WATCH_LIMIT_MS = 2 * 60 * 1000;

const isGone = (error: unknown) =>
  isAxiosError(error) && [403, 404].includes(error.response?.status ?? 0);

/**
 * Returns a function that follows the rescan a saved keystore password starts, and reads the installation and the lists
 * again once it is done. It polls the unaudited rescan-state route, because reading an installation writes an audit
 * event. `onLimit` runs when the rescan still hasn't finished after two minutes; nothing is followed after that.
 */
export const useWatchPkiInstallationRescan = (
  projectId: string,
  onLimit: (installation: TPkiInstallation) => void
) => {
  const queryClient = useQueryClient();
  const latestOnLimit = useRef(onLimit);
  useEffect(() => {
    latestOnLimit.current = onLimit;
  }, [onLimit]);
  const watches = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const active = watches.current;
    return () => {
      active.forEach((watch) => watch.abort());
      active.clear();
    };
  }, []);

  /** `saved` is the response to the save, so its lastCheckedAt is the one from before the rescan. */
  return useCallback(
    (saved: TPkiInstallation) => {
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
        try {
          const { data } = await apiRequest.get<TPkiInstallationRescanState>(
            `/api/v1/cert-manager/installations/${saved.id}/rescan-state`
          );
          isDone = data.lastCheckedAt !== before;
        } catch (error) {
          isDone = isGone(error);
        }
        if (watch.signal.aborted) return;
        if (isDone) {
          finish();
          return;
        }
        if (Date.now() >= endsAt) {
          watches.current.delete(saved.id);
          latestOnLimit.current(saved);
          return;
        }
        setTimeout(poll, RESCAN_POLL_MS);
      };
      setTimeout(poll, RESCAN_POLL_MS);
    },
    [projectId, queryClient]
  );
};
