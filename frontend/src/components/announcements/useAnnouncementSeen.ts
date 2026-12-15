import { useCallback, useMemo } from "react";

import {
  getUnseenAnnouncements,
  useGetRecentAnnouncements,
  useMarkAnnouncementSeen
} from "@app/hooks/api/announcement";

export const useAnnouncementSeen = () => {
  const { data } = useGetRecentAnnouncements();
  const { mutate: markSeenMutation } = useMarkAnnouncementSeen();

  const seenId = data?.lastSeenAnnouncementId ?? null;

  const unseen = useMemo(
    () => (data ? getUnseenAnnouncements(data.announcements, data) : []),
    [data]
  );

  const markSeen = useCallback(
    (id: string) => {
      if (id === seenId) return;
      markSeenMutation(id);
    },
    [seenId, markSeenMutation]
  );

  return { unseen, markSeen };
};
