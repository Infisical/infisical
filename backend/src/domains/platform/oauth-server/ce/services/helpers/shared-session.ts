import { ReadFrom } from "@app/domains/lib/data-access";
import { Session, TSessionDevice, TSessionService } from "@app/domains/platform/user-accounts/ce/module";

import { TOauthAuthorizationStore } from "../dependencies";

const SESSION_PAGE_SIZE = 100;

// An MCP connection keeps its session to itself, so revoking the connection can't also end another grant that reused
// it. The sessions come off a replica; one seen there committed with its row, so the rows are read from the primary.
export const findOrCreateSharedSession = async (
  sessionService: TSessionService,
  oauthAuthorizationStore: TOauthAuthorizationStore,
  device: TSessionDevice
): Promise<Session> => {
  let afterId: string | undefined;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const sessions = await sessionService.pageSessionsByDevice(device, { afterId, limit: SESSION_PAGE_SIZE });
    // eslint-disable-next-line no-await-in-loop
    const recordedIds = await oauthAuthorizationStore.listRecordedSessionIds(
      sessions.map(({ id }) => id),
      { readFrom: ReadFrom.Primary }
    );
    const recorded = new Set(recordedIds);
    const shared = sessions.find(({ id }) => !recorded.has(id));
    if (shared) return shared;
    if (sessions.length < SESSION_PAGE_SIZE) return sessionService.createSession(device);
    afterId = sessions[sessions.length - 1].id;
  }
};
