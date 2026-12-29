import { randomUUID } from "node:crypto";

import { ProjectType } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";

import { KmipClient } from "../../models/kmip-client";
import { KmipServer } from "../../models/kmip-server";
import { buildInMemoryKmipStores } from "../../testing/in-memory-kmip-stores";
import { KmipReadService } from "./service";

const setup = () => {
  const memory = buildInMemoryKmipStores();
  return { ...memory, kmipReadService: new KmipReadService(memory.kmipServerStore, memory.kmipClientStore) };
};

describe("KmipReadService.getServerForToken", () => {
  test("should return the server's current token version", async () => {
    // Setup
    const { kmipReadService, kmipServerStore } = setup();
    const kmipServer = KmipServer.create({ orgId: randomUUID(), name: "kmip", hostnamesOrIps: "" });
    const { id, orgId } = kmipServer;
    await kmipServerStore.insert(KmipServer.restore({ ...kmipServer.toJSON(), tokenVersion: 3 }));

    // Action
    const found = await kmipReadService.getServerForToken({ kmipServerId: id, orgId });

    // Assert
    expect(found).toEqual({ id, orgId, tokenVersion: 3 });
  });

  test("should read the primary, so a revoked token stops working at once", async () => {
    // Setup
    const { kmipReadService, kmipServerStore } = setup();
    const { id, orgId } = KmipServer.create({ orgId: randomUUID(), name: "kmip", hostnamesOrIps: "" });
    const findInOrg = vi.spyOn(kmipServerStore, "findInOrg");

    // Action
    await kmipReadService.getServerForToken({ kmipServerId: id, orgId }).catch(() => undefined);

    // Assert
    expect(findInOrg).toHaveBeenCalledExactlyOnceWith({ id, orgId }, { readFrom: ReadFrom.Primary });
  });

  test("should refuse an unknown or another org's server as not found", async () => {
    // Setup
    const { kmipReadService, kmipServerStore } = setup();
    const kmipServer = KmipServer.create({ orgId: randomUUID(), name: "kmip", hostnamesOrIps: "" });
    await kmipServerStore.insert(kmipServer);
    const unknownId = randomUUID();

    // Action
    const [unknown, foreign] = await Promise.allSettled([
      kmipReadService.getServerForToken({ kmipServerId: unknownId, orgId: kmipServer.orgId }),
      kmipReadService.getServerForToken({ kmipServerId: kmipServer.id, orgId: randomUUID() })
    ]);

    // Assert
    expect(unknown).toMatchObject({
      status: "rejected",
      reason: new EntityNotFoundError({ message: `KMIP server ${unknownId} not found` })
    });
    expect(foreign).toMatchObject({
      status: "rejected",
      reason: new EntityNotFoundError({ message: `KMIP server ${kmipServer.id} not found` })
    });
  });
});

describe("KmipReadService.countKmipClientsForOrg", () => {
  test("should count only clients of the org's live KMS projects", async () => {
    // Setup
    const { kmipReadService, kmipClientStore } = setup();
    const orgId = randomUUID();
    const addClientIn = async (project: Parameters<typeof kmipClientStore.seedProject>[1]) => {
      const projectId = randomUUID();
      kmipClientStore.seedProject(projectId, project);
      await kmipClientStore.insert(KmipClient.create({ projectId, name: "client", permissions: [] }));
    };
    await addClientIn({ orgId });
    await addClientIn({ orgId });
    await addClientIn({ orgId, deleteAfter: new Date() });
    await addClientIn({ orgId, type: ProjectType.SecretManager });
    await addClientIn({ orgId: randomUUID() });

    // Action
    const count = await kmipReadService.countKmipClientsForOrg(orgId);

    // Assert
    expect(count).toBe(2);
  });
});
