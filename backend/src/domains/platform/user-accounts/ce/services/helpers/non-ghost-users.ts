import { TReadOptions } from "@app/domains/lib/data-access";

import { TUserStore } from "../dependencies";

// Pages member user ids until `threshold` of them are users that aren't ghosts. Ghosts are few, so this stops within
// a page or two of the threshold instead of reading every member of a large org.
export const hasAtLeastNonGhostUsers = async ({
  userStore,
  pageUserIds,
  threshold,
  pageSize,
  options
}: {
  userStore: Pick<TUserStore, "listByIds">;
  pageUserIds: (afterUserId: string | undefined) => Promise<string[]>;
  threshold: number;
  pageSize: number;
  options?: TReadOptions;
}): Promise<boolean> => {
  let found = 0;
  let afterUserId: string | undefined;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const userIds = await pageUserIds(afterUserId);
    if (!userIds.length) return false;
    // eslint-disable-next-line no-await-in-loop
    found += (await userStore.listByIds(userIds, options)).length;
    if (found >= threshold) return true;
    if (userIds.length < pageSize) return false;
    afterUserId = userIds[userIds.length - 1];
  }
};
