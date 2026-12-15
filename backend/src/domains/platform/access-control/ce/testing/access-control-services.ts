import { TDbClient } from "@app/db";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";

import { AccessControlModule } from "../module";

// For other domains' integration tests: real Postgres, caches off. Events are recorded unless a real emitter is given.
export const accessControlServices = (
  db: TDbClient,
  eventEmitterService: TEventEmitterService = new FakeEventEmitterService()
) => {
  const { actorGrantsService, roleService, groupService, membershipService, privilegeService, groupMemberService } =
    new AccessControlModule({
      db,
      keyStore: new InMemoryKeyStore(),
      eventEmitterService,
      cacheMarkerTtlSeconds: 0
    });
  return { actorGrantsService, roleService, groupService, membershipService, privilegeService, groupMemberService };
};
