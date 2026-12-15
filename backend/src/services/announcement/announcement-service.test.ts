import { beforeEach, describe, expect, test, vi } from "vitest";

import { announcementServiceFactory } from "./announcement-service";

const contentful = vi.hoisted(() => ({
  entries: [] as { id: string; published: string }[]
}));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({
    ANNOUNCEMENTS_ENABLED: true,
    CONTENTFUL_SPACE_ID: "space",
    CONTENTFUL_DELIVERY_TOKEN: "token",
    CONTENTFUL_ENVIRONMENT: "master"
  })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/cache/with-cache", () => ({
  withCache: ({ fetcher }: { fetcher: () => Promise<unknown> }) => fetcher()
}));

vi.mock("@app/lib/config/request", () => ({
  request: {
    get: async () => ({
      data: {
        items: contentful.entries.map(({ id, published }) => ({
          sys: { id },
          fields: { title: id, body: id, published }
        }))
      }
    })
  }
}));

type TUserRow = {
  id: string;
  createdAt: Date;
  lastSeenAnnouncementId: string | null;
  lastSeenAnnouncementPublishedAt: Date | null;
};

const setup = (cursor: Partial<TUserRow> = {}) => {
  const user: TUserRow = {
    id: "user-1",
    createdAt: new Date("2025-01-01T00:00:00Z"),
    lastSeenAnnouncementId: null,
    lastSeenAnnouncementPublishedAt: null,
    ...cursor
  };
  const updateById = vi.fn(async (_id: string, data: Partial<TUserRow>) => {
    Object.assign(user, data);
    return user;
  });
  const userDAL = { findById: vi.fn(async () => user), updateById };
  const service = announcementServiceFactory({
    userDAL: userDAL as unknown as Parameters<typeof announcementServiceFactory>[0]["userDAL"],
    keyStore: {} as Parameters<typeof announcementServiceFactory>[0]["keyStore"]
  });
  return { service, user, updateById };
};

describe("announcement seen cursor", () => {
  beforeEach(() => {
    contentful.entries = [
      { id: "newest", published: "2026-12-01T00:00:00.000Z" },
      { id: "middle", published: "2026-11-01T00:00:00.000Z" },
      { id: "oldest", published: "2026-10-01T00:00:00.000Z" }
    ];
  });

  test("marking the newest announcement stores its publish date", async () => {
    const { service, user } = setup();

    const result = await service.markAnnouncementSeen({ userId: user.id, announcementId: "newest" });

    expect(result).toEqual({
      lastSeenAnnouncementId: "newest",
      lastSeenAnnouncementPublishedAt: "2026-12-01T00:00:00.000Z"
    });
    expect(user.lastSeenAnnouncementPublishedAt).toEqual(new Date("2026-12-01T00:00:00.000Z"));
  });

  test("a cursor saved with only an id resolves its publish date from the list", async () => {
    const { service, user } = setup({ lastSeenAnnouncementId: "middle" });

    const result = await service.listRecentAnnouncements({ userId: user.id });

    expect(result.lastSeenAnnouncementPublishedAt).toBe("2026-11-01T00:00:00.000Z");
  });

  test("the cursor keeps its date after the seen announcement is unpublished", async () => {
    const { service, user } = setup({
      lastSeenAnnouncementId: "newest",
      lastSeenAnnouncementPublishedAt: new Date("2026-12-01T00:00:00.000Z")
    });
    contentful.entries = contentful.entries.filter((entry) => entry.id !== "newest");

    const result = await service.listRecentAnnouncements({ userId: user.id });

    expect(result.announcements.map((a) => a.id)).toEqual(["middle", "oldest"]);
    expect(result.lastSeenAnnouncementPublishedAt).toBe("2026-12-01T00:00:00.000Z");
  });

  test("marking an older announcement does not move the cursor back", async () => {
    const { service, user, updateById } = setup({
      lastSeenAnnouncementId: "newest",
      lastSeenAnnouncementPublishedAt: new Date("2026-12-01T00:00:00.000Z")
    });

    const result = await service.markAnnouncementSeen({ userId: user.id, announcementId: "middle" });

    expect(result).toEqual({
      lastSeenAnnouncementId: "newest",
      lastSeenAnnouncementPublishedAt: "2026-12-01T00:00:00.000Z"
    });
    expect(updateById).not.toHaveBeenCalled();
  });

  test("marking an unknown announcement leaves the cursor unchanged", async () => {
    const { service, user, updateById } = setup();

    const result = await service.markAnnouncementSeen({ userId: user.id, announcementId: "missing" });

    expect(result).toEqual({ lastSeenAnnouncementId: null, lastSeenAnnouncementPublishedAt: null });
    expect(updateById).not.toHaveBeenCalled();
  });

  test("a newer entry published on the same day as the seen one still moves the cursor", async () => {
    contentful.entries = [
      { id: "same-day-newer", published: "2026-12-01" },
      { id: "same-day-older", published: "2026-12-01" },
      { id: "middle", published: "2026-11-01" }
    ];
    const { service, user } = setup({
      lastSeenAnnouncementId: "same-day-older",
      lastSeenAnnouncementPublishedAt: new Date("2026-12-01")
    });

    const result = await service.markAnnouncementSeen({ userId: user.id, announcementId: "same-day-newer" });

    expect(result.lastSeenAnnouncementId).toBe("same-day-newer");
    const unchanged = await service.markAnnouncementSeen({ userId: user.id, announcementId: "same-day-older" });
    expect(unchanged.lastSeenAnnouncementId).toBe("same-day-newer");
  });
});
