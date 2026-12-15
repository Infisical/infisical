export type TAnnouncement = {
  id: string;
  title: string;
  body: string;
  imageUrl: string | null;
  link: string | null;
  linkLabel: string | null;
  published: string;
};

export type TAnnouncementSeenCursor = {
  lastSeenAnnouncementId: string | null;
  lastSeenAnnouncementPublishedAt: string | null;
};

export type TRecentAnnouncementsResponse = TAnnouncementSeenCursor & {
  announcements: TAnnouncement[];
};
