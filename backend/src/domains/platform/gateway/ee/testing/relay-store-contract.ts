import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { Relay } from "../models/relay";
import { TRelayStore } from "../services/dependencies";
import { InMemoryRelayStore } from "./in-memory-relay-store";

export type TRelayStoreFixture = {
  relayStore: TRelayStore;
  newOrg: () => Promise<string>;
  newSubOrg: (rootOrgId: string) => Promise<string>;
  // A machine identity in the org, for the legacy identity-bound relays.
  newIdentity: (orgId: string) => Promise<string>;
};

export const inMemoryRelayStoreFixture = async (): Promise<TRelayStoreFixture> => {
  const relayStore = new InMemoryRelayStore();
  return {
    relayStore,
    newOrg: async () => randomUUID(),
    newSubOrg: async (rootOrgId) => {
      const id = randomUUID();
      relayStore.seedSubOrganization(id, rootOrgId);
      return id;
    },
    newIdentity: async () => randomUUID()
  };
};

const HOUR = Relay.HEARTBEAT_STALE_AFTER_MS;
const ago = (ms: number) => new Date(Date.now() - ms);
const uniqueName = () => `relay-${randomUUID().slice(0, 8)}`;
const idsOf = (relays: Relay[]) => relays.map((relay) => relay.id).sort();

export const describeRelayStoreContract = (name: string, setup: () => Promise<TRelayStoreFixture>) => {
  describe(`RelayStore contract: ${name}`, () => {
    const insertRelay = async (
      relayStore: TRelayStore,
      input: { orgId: string | null; name?: string; identityId?: string }
    ) => {
      const relay = Relay.create({ ...input, name: input.name ?? uniqueName(), host: "relay.example.com" });
      await relayStore.insert(relay);
      return relay;
    };

    test("should count the org relays of the root org and its sub-orgs, not instance or other orgs' relays", async () => {
      // Setup
      const { relayStore, newOrg, newSubOrg } = await setup();
      const rootOrgId = await newOrg();
      await insertRelay(relayStore, { orgId: rootOrgId });
      await insertRelay(relayStore, { orgId: await newSubOrg(rootOrgId) });
      await insertRelay(relayStore, { orgId: await newOrg() });
      await insertRelay(relayStore, { orgId: null });

      // Action
      const count = await relayStore.countInOrgTree(rootOrgId);

      // Assert
      expect(count).toBe(2);
    });

    test("should insert a relay and read every column back", async () => {
      // Setup
      const { relayStore, newOrg, newIdentity } = await setup();
      const orgId = await newOrg();
      const relay = Relay.create({
        name: uniqueName(),
        host: "relay.example.com",
        orgId,
        identityId: await newIdentity(orgId)
      });

      // Action
      await relayStore.insert(relay);
      const found = await relayStore.findById(relay.id);

      // Assert
      expect(found?.toJSON()).toEqual({
        ...relay.toJSON(),
        createdAt: expect.any(Date) as Date,
        updatedAt: expect.any(Date) as Date
      });
    });

    test("should find nothing for an unknown id, a non-uuid id or another org", async () => {
      // Setup
      const { relayStore, newOrg } = await setup();
      const relay = await insertRelay(relayStore, { orgId: await newOrg() });
      const otherOrgId = await newOrg();

      // Action
      const results = await Promise.all([
        relayStore.findById(randomUUID()),
        relayStore.findById("not-a-uuid"),
        relayStore.findInOrg({ id: relay.id, orgId: otherOrgId }),
        relayStore.findInOrg({ id: relay.id, orgId: "not-a-uuid" })
      ]);

      // Assert
      expect(results).toEqual([null, null, null, null]);
      expect((await relayStore.findInOrg({ id: relay.id, orgId: relay.orgId as string }))?.id).toBe(relay.id);
    });

    test("should find a relay by name in its org, and an instance relay by name when orgId is null", async () => {
      // Setup
      const { relayStore, newOrg } = await setup();
      const orgId = await newOrg();
      const relayName = uniqueName();
      const orgRelay = await insertRelay(relayStore, { orgId, name: relayName });
      const instanceRelay = await insertRelay(relayStore, { orgId: null, name: relayName });

      // Action
      const inOrg = await relayStore.findByName({ name: relayName, orgId });
      const inInstance = await relayStore.findByName({ name: relayName, orgId: null });
      const inOtherOrg = await relayStore.findByName({ name: relayName, orgId: await newOrg() });

      // Assert
      expect([inOrg?.id, inInstance?.id, inOtherOrg]).toEqual([orgRelay.id, instanceRelay.id, null]);
      expect(inInstance?.isInstanceRelay()).toBe(true);
    });

    test("should find a relay by its identity only in the identity's org", async () => {
      // Setup
      const { relayStore, newOrg, newIdentity } = await setup();
      const orgId = await newOrg();
      const identityId = await newIdentity(orgId);
      const relay = await insertRelay(relayStore, { orgId, identityId });

      // Action
      const found = await relayStore.findByIdentity({ identityId, orgId });
      const elsewhere = await relayStore.findByIdentity({ identityId, orgId: await newOrg() });
      const notUuid = await relayStore.findByIdentity({ identityId: "not-a-uuid", orgId });

      // Assert
      expect([found?.id, elsewhere, notUuid]).toEqual([relay.id, null, null]);
    });

    test("should list an org's relays apart from instance relays and other orgs' relays", async () => {
      // Setup
      const { relayStore, newOrg } = await setup();
      const orgId = await newOrg();
      const first = await insertRelay(relayStore, { orgId });
      const second = await insertRelay(relayStore, { orgId });
      const other = await insertRelay(relayStore, { orgId: await newOrg() });
      const instance = await insertRelay(relayStore, { orgId: null });

      // Action
      const orgRelays = await relayStore.list({ orgId });
      const instanceRelays = await relayStore.list({ orgId: null });

      // Assert
      expect(idsOf(orgRelays)).toEqual([first.id, second.id].sort());
      expect(idsOf(instanceRelays)).toContain(instance.id);
      expect(idsOf(instanceRelays).filter((id) => [first.id, second.id, other.id].includes(id))).toEqual([]);
    });

    test("should refuse a second relay with the same name in an org and keep the first", async () => {
      // Setup
      const { relayStore, newOrg } = await setup();
      const orgId = await newOrg();
      const relayName = uniqueName();
      const first = await insertRelay(relayStore, { orgId, name: relayName });

      // Action
      const result = insertRelay(relayStore, { orgId, name: relayName });

      // Assert
      await expect(result).rejects.toThrow(RuleViolationError);
      await expect(result).rejects.toThrow(`A relay named "${relayName}" already exists`);
      expect(idsOf(await relayStore.list({ orgId }))).toEqual([first.id]);
    });

    test("should allow the same relay name in another org", async () => {
      // Setup
      const { relayStore, newOrg } = await setup();
      const relayName = uniqueName();
      await insertRelay(relayStore, { orgId: await newOrg(), name: relayName });
      const otherOrgId = await newOrg();

      // Action
      const relay = await insertRelay(relayStore, { orgId: otherOrgId, name: relayName });

      // Assert
      expect((await relayStore.findByName({ name: relayName, orgId: otherOrgId }))?.id).toBe(relay.id);
    });

    test("should allow two instance relays with the same name", async () => {
      // Setup
      const { relayStore } = await setup();
      const relayName = uniqueName();
      const first = await insertRelay(relayStore, { orgId: null, name: relayName });

      // Action
      const second = await insertRelay(relayStore, { orgId: null, name: relayName });

      // Assert
      const instanceIds = idsOf(await relayStore.list({ orgId: null }));
      expect(instanceIds).toEqual(expect.arrayContaining([first.id, second.id]));
    });

    test("should change only the host and return the updated relay", async () => {
      // Setup
      const { relayStore, newOrg } = await setup();
      const relay = await insertRelay(relayStore, { orgId: await newOrg() });

      // Action
      const updated = await relayStore.updateHost(relay.id, "relay2.example.com");
      const unknown = await relayStore.updateHost(randomUUID(), "relay2.example.com");

      // Assert
      expect(updated?.toJSON()).toEqual({
        ...relay.toJSON(),
        host: "relay2.example.com",
        createdAt: expect.any(Date) as Date,
        updatedAt: expect.any(Date) as Date
      });
      expect(unknown).toBeNull();
      expect((await relayStore.findById(relay.id))?.host).toBe("relay2.example.com");
    });

    test("should record a heartbeat", async () => {
      // Setup
      const { relayStore, newOrg } = await setup();
      const relay = await insertRelay(relayStore, { orgId: await newOrg() });
      const at = ago(1000);

      // Action
      await relayStore.recordHeartbeat(relay.id, at);

      // Assert
      expect((await relayStore.findById(relay.id))?.heartbeat?.getTime()).toBe(at.getTime());
    });

    test("should list only relays whose heartbeat is over an hour old and not alerted since", async () => {
      // Setup
      const { relayStore, newOrg } = await setup();
      const orgId = await newOrg();
      const neverBeat = await insertRelay(relayStore, { orgId });
      const fresh = await insertRelay(relayStore, { orgId });
      const stale = await insertRelay(relayStore, { orgId: null });
      const alerted = await insertRelay(relayStore, { orgId });
      const rearmed = await insertRelay(relayStore, { orgId });
      await relayStore.recordHeartbeat(fresh.id, ago(HOUR - 60_000));
      await relayStore.recordHeartbeat(stale.id, ago(HOUR + 60_000));
      await relayStore.recordHeartbeat(alerted.id, ago(2 * HOUR));
      await relayStore.markHealthAlerted([alerted.id], ago(HOUR));
      await relayStore.markHealthAlerted([rearmed.id], ago(3 * HOUR));
      await relayStore.recordHeartbeat(rearmed.id, ago(2 * HOUR));

      // Action
      const due = await relayStore.listHeartbeatStale();

      // Assert
      const mine = new Set([neverBeat.id, fresh.id, stale.id, alerted.id, rearmed.id]);
      expect(idsOf(due.filter((relay) => mine.has(relay.id)))).toEqual([stale.id, rearmed.id].sort());
    });

    test("should stamp every given relay as alerted in one call and leave the rest", async () => {
      // Setup
      const { relayStore, newOrg } = await setup();
      const orgId = await newOrg();
      const first = await insertRelay(relayStore, { orgId });
      const second = await insertRelay(relayStore, { orgId: null });
      const untouched = await insertRelay(relayStore, { orgId });
      const at = ago(1000);

      // Action
      await relayStore.markHealthAlerted([first.id, second.id, "not-a-uuid"], at);
      await relayStore.markHealthAlerted([], at);

      // Assert
      const [a, b, c] = await Promise.all([first, second, untouched].map((relay) => relayStore.findById(relay.id)));
      expect([a?.healthAlertedAt?.getTime(), b?.healthAlertedAt?.getTime(), c?.healthAlertedAt]).toEqual([
        at.getTime(),
        at.getTime(),
        null
      ]);
    });

    test("should increment the token version and clear the heartbeat, keeping the alert stamp", async () => {
      // Setup
      const { relayStore, newOrg } = await setup();
      const relay = await insertRelay(relayStore, { orgId: await newOrg() });
      const alertedAt = ago(1000);
      await relayStore.recordHeartbeat(relay.id, ago(2000));
      await relayStore.markHealthAlerted([relay.id], alertedAt);

      // Action
      const first = await relayStore.bumpTokenVersion(relay.id);
      const second = await relayStore.bumpTokenVersion(relay.id);
      const unknown = await relayStore.bumpTokenVersion(randomUUID());

      // Assert
      expect([first, second, unknown]).toEqual([1, 2, null]);
      const found = await relayStore.findById(relay.id);
      expect([found?.tokenVersion, found?.heartbeat, found?.healthAlertedAt?.getTime()]).toEqual([
        2,
        null,
        alertedAt.getTime()
      ]);
    });

    test("should delete a relay once and return it", async () => {
      // Setup
      const { relayStore, newOrg } = await setup();
      const relay = await insertRelay(relayStore, { orgId: await newOrg() });

      // Action
      const deleted = await relayStore.delete(relay.id);
      const again = await relayStore.delete(relay.id);

      // Assert
      expect([deleted?.id, again]).toEqual([relay.id, null]);
      expect(await relayStore.findById(relay.id)).toBeNull();
    });
  });
};
