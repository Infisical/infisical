import { useRef, useState } from "react";
import { isAxiosError } from "axios";

type Versioned = { editVersion: string };

const STALE_EDIT_ERROR = "StaleDiscoveryJobEdit";

const RELOADED =
  "This discovery job was reloaded with its latest saved version. Review it and save again.";

/**
 * Owns the saved job an edit started from, and sends the edit with its editVersion. A stale-edit 409 means someone else
 * saved first: the job is reloaded and the form reset to it, so the next save starts from their version rather than
 * overwriting it with a stale draft. When that reload fails, the next save reloads instead of sending.
 */
export const useSaveEdit = <TJob extends Versioned>({
  job,
  reload,
  onReloaded,
  send
}: {
  job?: TJob;
  reload: () => Promise<TJob | undefined>;
  onReloaded: (latest: TJob) => void;
  send: (expectedEditVersion: string | undefined) => Promise<unknown>;
}) => {
  const [savedJob, setSavedJob] = useState(job);
  const isStale = useRef(false);

  const reloadLatest = async () => {
    const latest = await reload().catch(() => undefined);
    isStale.current = !latest;
    if (!latest) return;
    setSavedJob(latest);
    onReloaded(latest);
  };

  const save = async () => {
    if (isStale.current) {
      await reloadLatest();
      throw new Error(
        isStale.current
          ? "Couldn't load the latest version of this discovery job. Try again."
          : RELOADED
      );
    }
    try {
      await send(savedJob?.editVersion);
    } catch (error) {
      // The other 409 ("Conflict") is a save that raced another one; the draft is still good to send again.
      if (isAxiosError(error) && error.response?.data?.error === STALE_EDIT_ERROR)
        await reloadLatest();
      throw error;
    }
  };

  return { savedJob, save };
};
