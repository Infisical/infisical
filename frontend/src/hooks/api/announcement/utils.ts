import { TAnnouncement, TAnnouncementSeenCursor } from "./types";

// Announcements arrive newest first, and entries published at the same instant keep that
// order, so the list position breaks the tie for date-only publish dates.
export const getUnseenAnnouncements = (
  announcements: TAnnouncement[],
  { lastSeenAnnouncementId, lastSeenAnnouncementPublishedAt }: TAnnouncementSeenCursor
) => {
  if (!lastSeenAnnouncementPublishedAt) return announcements;
  const seenAt = new Date(lastSeenAnnouncementPublishedAt).getTime();
  const seenIndex = announcements.findIndex((item) => item.id === lastSeenAnnouncementId);
  return announcements.filter((item, index) => {
    const publishedAt = new Date(item.published).getTime();
    if (publishedAt !== seenAt) return publishedAt > seenAt;
    return seenIndex !== -1 && index < seenIndex;
  });
};
