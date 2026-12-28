import { randomUUID } from "node:crypto";

import { Gateway } from "../models/gateway";
import { TGatewayStore } from "../services/dependencies";
import { InMemoryGatewayStore } from "./in-memory-gateway-store";

// Foreign keys make each backend create its own orgs, identities and relays.
export type TGatewayStoreFixture = {
  gatewayStore: TGatewayStore;
  newOrg: () => Promise<{ id: string; name: string }>;
  newSubOrg: (rootOrgId: string) => Promise<{ id: string; name: string }>;
  newIdentity: (orgId: string) => Promise<{ id: string; name: string }>;
  newRelay: () => Promise<string>;
  // Runs the work on a store bound to one transaction, as the stores bundle from `run` is.
  inTransaction: <T>(work: (gatewayStore: TGatewayStore) => Promise<T>) => Promise<T>;
};

export const inMemoryGatewayStoreFixture = async (): Promise<TGatewayStoreFixture> => {
  const gatewayStore = new InMemoryGatewayStore();
  return {
    gatewayStore,
    newOrg: async () => {
      const org = { id: randomUUID(), name: `org-${randomUUID().slice(0, 8)}` };
      gatewayStore.seedOrganization(org.id, org.name);
      return org;
    },
    newSubOrg: async (rootOrgId) => {
      const org = { id: randomUUID(), name: `org-${randomUUID().slice(0, 8)}` };
      gatewayStore.seedOrganization(org.id, org.name, rootOrgId);
      return org;
    },
    newIdentity: async () => {
      const identity = { id: randomUUID(), name: `identity-${randomUUID().slice(0, 8)}` };
      gatewayStore.seedIdentity(identity.id, identity.name);
      return identity;
    },
    newRelay: async () => randomUUID(),
    inTransaction: (work) => work(gatewayStore)
  };
};

const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR_MS);
const uniqueName = (prefix = "gw") => `${prefix}-${randomUUID().slice(0, 8)}`;

const noTransports = { relayId: null, directAddress: null, heartbeat: null, directHeartbeat: null };

export const describeGatewayStoreContract = (name: string, setup: () => Promise<TGatewayStoreFixture>) => {
  describe(`GatewayStore contract: ${name}`, () => {
    const newGateway = async (fixture: TGatewayStoreFixture, orgId?: string) => {
      const gateway = Gateway.create({ orgId: orgId ?? (await fixture.newOrg()).id, name: uniqueName() });
      await fixture.gatewayStore.insert(gateway);
      return gateway;
    };

    // A gateway on a direct address whose last probe was at `probedAt`.
    const directGateway = async (fixture: TGatewayStoreFixture, probedAt: Date, orgId?: string) => {
      const gateway = await newGateway(fixture, orgId);
      await fixture.gatewayStore.writeTransports({
        id: gateway.id,
        tokenVersion: 0,
        transports: { ...noTransports, directAddress: "gw.internal:8443" }
      });
      await fixture.gatewayStore.recordProbe(gateway.id, { transport: "direct", at: probedAt, heartbeatTTL: 180 });
      return gateway;
    };

    describe("GatewayStore.insert", () => {
      test("should insert a gateway and find it by id, in its org, by name and with its org name", async () => {
        // Setup
        const fixture = await setup();
        const org = await fixture.newOrg();
        const gateway = Gateway.create({ orgId: org.id, name: uniqueName() });

        // Action
        await fixture.gatewayStore.insert(gateway);

        // Assert
        const found = await Promise.all([
          fixture.gatewayStore.findById(gateway.id),
          fixture.gatewayStore.findInOrg({ id: gateway.id, orgId: org.id }),
          fixture.gatewayStore.findByName({ orgId: org.id, name: gateway.name })
        ]);
        expect(found.map((row) => row?.toJSON())).toEqual([gateway.toJSON(), gateway.toJSON(), gateway.toJSON()]);
        expect(await fixture.gatewayStore.findWithOrgName(gateway.id)).toEqual({
          ...gateway.toJSON(),
          orgName: org.name
        });
      });

      test("should refuse a second gateway with the same name in the org, and allow it in another org", async () => {
        // Setup
        const fixture = await setup();
        const first = await newGateway(fixture);
        const otherOrg = await fixture.newOrg();

        // Action
        const duplicate = fixture.gatewayStore.insert(Gateway.create({ orgId: first.orgId, name: first.name }));

        // Assert
        await expect(duplicate).rejects.toThrow(`A gateway named "${first.name}" already exists`);
        await fixture.gatewayStore.insert(Gateway.create({ orgId: otherOrg.id, name: first.name }));
        expect(await fixture.gatewayStore.countInOrgTree(first.orgId)).toBe(1);
      });
    });

    describe("GatewayStore.countInOrgTree", () => {
      test("should count the gateways of the root org and its sub-orgs, not another org's", async () => {
        // Setup
        const fixture = await setup();
        const root = await fixture.newOrg();
        const sub = await fixture.newSubOrg(root.id);
        const other = await fixture.newOrg();
        await newGateway(fixture, root.id);
        await newGateway(fixture, sub.id);
        await newGateway(fixture, other.id);

        // Action
        const count = await fixture.gatewayStore.countInOrgTree(root.id);

        // Assert
        expect(count).toBe(2);
      });
    });

    describe("GatewayStore.findInOrg", () => {
      test("should not find a gateway in another org, an unknown id or a malformed id", async () => {
        // Setup
        const fixture = await setup();
        const gateway = await newGateway(fixture);
        const otherOrg = await fixture.newOrg();

        // Action
        const found = await Promise.all([
          fixture.gatewayStore.findInOrg({ id: gateway.id, orgId: otherOrg.id }),
          fixture.gatewayStore.findInOrg({ id: randomUUID(), orgId: gateway.orgId }),
          fixture.gatewayStore.findById("not-a-uuid"),
          fixture.gatewayStore.findWithOrgName("not-a-uuid")
        ]);

        // Assert
        expect(found).toEqual([null, null, null, null]);
      });
    });

    describe("GatewayStore.findByIdentity", () => {
      test("should find an identity's gateway, scoped to the org only when one is given", async () => {
        // Setup
        const fixture = await setup();
        const org = await fixture.newOrg();
        const otherOrg = await fixture.newOrg();
        const identity = await fixture.newIdentity(org.id);
        const gateway = Gateway.create({ orgId: org.id, name: uniqueName(), identityId: identity.id });
        await fixture.gatewayStore.insert(gateway);

        // Action
        const found = await Promise.all([
          fixture.gatewayStore.findByIdentity({ identityId: identity.id }),
          fixture.gatewayStore.findByIdentity({ identityId: identity.id, orgId: org.id }),
          fixture.gatewayStore.findByIdentity({ identityId: identity.id, orgId: otherOrg.id })
        ]);

        // Assert
        expect(found.map((row) => row?.id ?? null)).toEqual([gateway.id, gateway.id, null]);
      });
    });

    describe("GatewayStore.listByOrg", () => {
      test("should list the org's gateways with their identity, or null when enrolled without one", async () => {
        // Setup
        const fixture = await setup();
        const org = await fixture.newOrg();
        const identity = await fixture.newIdentity(org.id);
        const withIdentity = Gateway.create({ orgId: org.id, name: uniqueName(), identityId: identity.id });
        await fixture.gatewayStore.insert(withIdentity);
        const enrolled = await newGateway(fixture, org.id);
        await newGateway(fixture);

        // Action
        const listed = await fixture.gatewayStore.listByOrg(org.id);

        // Assert
        expect(listed.map(({ id, identity: listedIdentity }) => ({ id, identity: listedIdentity }))).toEqual(
          expect.arrayContaining([
            { id: withIdentity.id, identity: { id: identity.id, name: identity.name } },
            { id: enrolled.id, identity: null }
          ])
        );
        expect(listed).toHaveLength(2);
      });
    });

    describe("GatewayStore.listByIds", () => {
      test("should return only the org's gateways among the ids, dropping unknown and malformed ids", async () => {
        // Setup
        const fixture = await setup();
        const org = await fixture.newOrg();
        const mine = await newGateway(fixture, org.id);
        const theirs = await newGateway(fixture);

        // Action
        const listed = await fixture.gatewayStore.listByIds({
          orgId: org.id,
          ids: [mine.id, theirs.id, randomUUID(), "not-a-uuid"]
        });

        // Assert
        expect(listed.map((gateway) => gateway.id)).toEqual([mine.id]);
        expect(await fixture.gatewayStore.listByIds({ orgId: org.id, ids: [] })).toEqual([]);
      });
    });

    describe("GatewayStore.listByRelay", () => {
      test("should list the gateways on a relay", async () => {
        // Setup
        const fixture = await setup();
        const relayId = await fixture.newRelay();
        const onRelay = await newGateway(fixture);
        await newGateway(fixture);
        await fixture.gatewayStore.writeTransports({
          id: onRelay.id,
          tokenVersion: 0,
          transports: { ...noTransports, relayId }
        });

        // Action
        const listed = await fixture.gatewayStore.listByRelay(relayId);

        // Assert
        expect(listed.map((gateway) => gateway.id)).toEqual([onRelay.id]);
      });
    });

    describe("GatewayStore.upsertForIdentity", () => {
      test("should keep the row's id and token version when an identity registers again", async () => {
        // Setup
        const fixture = await setup();
        const org = await fixture.newOrg();
        const identity = await fixture.newIdentity(org.id);
        const relayId = await fixture.newRelay();
        const first = await fixture.gatewayStore.upsertForIdentity(
          Gateway.create({ orgId: org.id, name: uniqueName(), identityId: identity.id, directAddress: "a.internal:1" })
        );
        await fixture.gatewayStore.bumpTokenVersion(first.id);

        // Action
        const second = await fixture.gatewayStore.upsertForIdentity(
          Gateway.create({ orgId: org.id, name: uniqueName(), identityId: identity.id, relayId, cliVersion: "0.41.0" })
        );

        // Assert
        expect(second.id).toBe(first.id);
        expect(second.tokenVersion).toBe(1);
        expect(second).toMatchObject({ relayId, directAddress: null, cliVersion: "0.41.0" });
        expect((await fixture.gatewayStore.findById(first.id))?.name).toBe(second.name);
      });

      test("should refuse a name another gateway in the org holds", async () => {
        // Setup
        const fixture = await setup();
        const taken = await newGateway(fixture);
        const identity = await fixture.newIdentity(taken.orgId);

        // Action
        const result = fixture.gatewayStore.upsertForIdentity(
          Gateway.create({ orgId: taken.orgId, name: taken.name, identityId: identity.id })
        );

        // Assert
        await expect(result).rejects.toThrow("A gateway with this name already exists");
        expect(await fixture.gatewayStore.findByIdentity({ identityId: identity.id })).toBeNull();
      });
    });

    describe("GatewayStore.rename", () => {
      test("should rename the gateway and return the renamed row", async () => {
        // Setup
        const fixture = await setup();
        const gateway = await newGateway(fixture);
        const newName = uniqueName();

        // Action
        const renamed = await fixture.gatewayStore.rename(gateway.id, newName);

        // Assert
        expect(renamed?.name).toBe(newName);
        expect((await fixture.gatewayStore.findById(gateway.id))?.name).toBe(newName);
      });

      test("should refuse a name taken in the org and return null for a missing gateway", async () => {
        // Setup
        const fixture = await setup();
        const gateway = await newGateway(fixture);
        const other = await newGateway(fixture, gateway.orgId);

        // Action
        const taken = fixture.gatewayStore.rename(gateway.id, other.name);

        // Assert
        await expect(taken).rejects.toThrow(`A gateway named "${other.name}" already exists`);
        expect((await fixture.gatewayStore.findById(gateway.id))?.name).toBe(gateway.name);
        expect(await fixture.gatewayStore.rename(randomUUID(), uniqueName())).toBeNull();
      });
    });

    describe("GatewayStore.writeTransports", () => {
      test("should write nothing when the token version has moved on", async () => {
        // Setup
        const fixture = await setup();
        const gateway = await newGateway(fixture);
        await fixture.gatewayStore.bumpTokenVersion(gateway.id);

        // Action
        const written = await fixture.gatewayStore.writeTransports({
          id: gateway.id,
          tokenVersion: 0,
          transports: { ...noTransports, directAddress: "gw.internal:8443" }
        });

        // Assert
        expect(written).toBe(false);
        expect((await fixture.gatewayStore.findById(gateway.id))?.directAddress).toBeNull();
      });

      test("should write the transports, leaving the CLI version alone when it is not given", async () => {
        // Setup
        const fixture = await setup();
        const gateway = await newGateway(fixture);
        const relayId = await fixture.newRelay();
        const reportedAt = hoursAgo(1);
        await fixture.gatewayStore.saveAgentReport(gateway.id, {
          capabilities: { pkcs11: true },
          cliVersion: "0.40.0",
          cliVersionReportedAt: reportedAt
        });

        // Action
        const written = await fixture.gatewayStore.writeTransports({
          id: gateway.id,
          tokenVersion: 0,
          transports: { relayId, directAddress: "gw.internal:8443", heartbeat: null, directHeartbeat: null }
        });

        // Assert
        expect(written).toBe(true);
        expect((await fixture.gatewayStore.findById(gateway.id))?.toJSON()).toMatchObject({
          relayId,
          directAddress: "gw.internal:8443",
          cliVersion: "0.40.0",
          cliVersionReportedAt: reportedAt,
          capabilities: { pkcs11: true }
        });
      });

      test("should clear healthAlertedAt when asked to re-arm the offline alert", async () => {
        // Setup
        const fixture = await setup();
        const gateway = await directGateway(fixture, hoursAgo(2));
        await fixture.inTransaction((store) => store.claimOfflineAlerts([gateway.id]));

        // Action
        await fixture.gatewayStore.writeTransports({
          id: gateway.id,
          tokenVersion: 0,
          transports: { ...noTransports, directAddress: "gw.internal:8443", healthAlertedAt: null }
        });
        await fixture.gatewayStore.recordProbe(gateway.id, { transport: "direct", at: hoursAgo(2), heartbeatTTL: 180 });

        // Assert
        expect((await fixture.gatewayStore.listOfflineDue()).map((due) => due.id)).toContain(gateway.id);
      });
    });

    describe("GatewayStore.recordProbe", () => {
      test("should write the probed transport's heartbeat and the TTL, and only the TTL for none", async () => {
        // Setup
        const fixture = await setup();
        const gateway = await newGateway(fixture);
        const directAt = hoursAgo(1);
        const relayAt = hoursAgo(2);

        // Action
        await fixture.gatewayStore.recordProbe(gateway.id, { transport: "direct", at: directAt, heartbeatTTL: 180 });
        await fixture.gatewayStore.recordProbe(gateway.id, { transport: "relay", at: relayAt, heartbeatTTL: 120 });
        await fixture.gatewayStore.recordProbe(gateway.id, { transport: "none", at: new Date(), heartbeatTTL: 0 });

        // Assert
        expect((await fixture.gatewayStore.findById(gateway.id))?.toJSON()).toMatchObject({
          directHeartbeat: directAt,
          heartbeat: relayAt,
          heartbeatTTL: 0
        });
      });
    });

    describe("GatewayStore.bumpTokenVersion", () => {
      test("should increment the version and clear every probe, and return null for a missing gateway", async () => {
        // Setup
        const fixture = await setup();
        const gateway = await directGateway(fixture, new Date());

        // Action
        const versions = [
          await fixture.gatewayStore.bumpTokenVersion(gateway.id),
          await fixture.gatewayStore.bumpTokenVersion(gateway.id),
          await fixture.gatewayStore.bumpTokenVersion(randomUUID())
        ];

        // Assert
        expect(versions).toEqual([1, 2, null]);
        expect((await fixture.gatewayStore.findById(gateway.id))?.toJSON()).toMatchObject({
          tokenVersion: 2,
          heartbeat: null,
          directHeartbeat: null,
          heartbeatTTL: null,
          directAddress: "gw.internal:8443"
        });
      });
    });

    describe("GatewayStore.clearTransports", () => {
      test("should forget the relay and the direct address", async () => {
        // Setup
        const fixture = await setup();
        const gateway = await directGateway(fixture, new Date());

        // Action
        await fixture.gatewayStore.clearTransports(gateway.id);

        // Assert
        const cleared = await fixture.gatewayStore.findById(gateway.id);
        expect(cleared?.toJSON()).toMatchObject({ relayId: null, directAddress: null });
        expect(cleared?.isReachable(new Date())).toBe(false);
      });
    });

    describe("GatewayStore.saveEncryptedPamSessionKey", () => {
      test("should store the encrypted key", async () => {
        // Setup
        const fixture = await setup();
        const gateway = await newGateway(fixture);

        // Action
        await fixture.gatewayStore.saveEncryptedPamSessionKey(gateway.id, Buffer.from("encrypted-key"));

        // Assert
        expect((await fixture.gatewayStore.findById(gateway.id))?.encryptedPamSessionKey).toEqual(
          Buffer.from("encrypted-key")
        );
      });
    });

    describe("GatewayStore.delete", () => {
      test("should return the deleted gateway, then null once it is gone", async () => {
        // Setup
        const fixture = await setup();
        const gateway = await newGateway(fixture);

        // Action
        const deleted = await fixture.gatewayStore.delete(gateway.id);

        // Assert
        expect(deleted?.toJSON()).toEqual(gateway.toJSON());
        expect(await fixture.gatewayStore.findById(gateway.id)).toBeNull();
        expect(await fixture.gatewayStore.delete(gateway.id)).toBeNull();
      });
    });

    describe("GatewayStore.claimOfflineAlerts", () => {
      test("should list a gateway down for hours as due, and claim it once", async () => {
        // Setup
        const fixture = await setup();
        const lastSeen = hoursAgo(2);
        const down = await directGateway(fixture, lastSeen);
        const up = await directGateway(fixture, new Date());
        const due = await fixture.gatewayStore.listOfflineDue();

        // Action
        const first = await fixture.inTransaction((store) => store.claimOfflineAlerts([down.id, up.id]));
        const second = await fixture.inTransaction((store) => store.claimOfflineAlerts([down.id, up.id]));

        // Assert
        expect(due).toContainEqual({ id: down.id, orgId: down.orgId, name: down.name });
        expect(due.map((gateway) => gateway.id)).not.toContain(up.id);
        expect(first).toEqual([{ id: down.id, orgId: down.orgId, name: down.name, lastSeenAt: lastSeen }]);
        expect(second).toEqual([]);
        expect((await fixture.gatewayStore.listOfflineDue()).map((gateway) => gateway.id)).not.toContain(down.id);
      });

      test("should not list or claim a gateway that was never probed or went down only minutes ago", async () => {
        // Setup
        const fixture = await setup();
        const neverProbed = await newGateway(fixture);
        const justDown = await directGateway(fixture, new Date(Date.now() - 5 * 60 * 1000));
        await fixture.gatewayStore.recordProbe(justDown.id, { transport: "none", at: new Date(), heartbeatTTL: 0 });

        // Action
        const claimed = await fixture.inTransaction((store) => store.claimOfflineAlerts([neverProbed.id, justDown.id]));

        // Assert
        expect(claimed).toEqual([]);
        const dueIds = (await fixture.gatewayStore.listOfflineDue()).map((gateway) => gateway.id);
        expect(dueIds).not.toContain(neverProbed.id);
        expect(dueIds).not.toContain(justDown.id);
      });
    });

    describe("GatewayStore.listUsageByRootOrg", () => {
      const usageFor = async (fixture: TGatewayStoreFixture, rootOrgId: string) => {
        const usage = await fixture.gatewayStore.listUsageByRootOrg();
        return { row: usage.find((r) => r.rootOrgId === rootOrgId), orgIds: usage.map((r) => r.rootOrgId) };
      };

      test("should roll a sub-org's gateways up and split them by transport and reachability", async () => {
        // Setup
        const fixture = await setup();
        const root = await fixture.newOrg();
        const subOrg = await fixture.newSubOrg(root.id);
        const relayId = await fixture.newRelay();
        await directGateway(fixture, new Date(), root.id);
        const relayOnly = await newGateway(fixture, root.id);
        await fixture.gatewayStore.writeTransports({
          id: relayOnly.id,
          tokenVersion: 0,
          transports: { ...noTransports, relayId }
        });
        await fixture.gatewayStore.recordProbe(relayOnly.id, {
          transport: "relay",
          at: hoursAgo(1),
          heartbeatTTL: 180
        });
        const both = await newGateway(fixture, root.id);
        await fixture.gatewayStore.writeTransports({
          id: both.id,
          tokenVersion: 0,
          transports: { ...noTransports, relayId, directAddress: "gw.internal:8443" }
        });
        await fixture.gatewayStore.recordProbe(both.id, { transport: "relay", at: new Date(), heartbeatTTL: 180 });
        await newGateway(fixture, subOrg.id);

        // Action
        const { row, orgIds } = await usageFor(fixture, root.id);

        // Assert
        expect(row).toMatchObject({
          gateways: 4,
          reachableGateways: 2,
          directOnlyGateways: 1,
          relayOnlyGateways: 1,
          directAndRelayGateways: 1
        });
        expect(orgIds).not.toContain(subOrg.id);
      });

      test("should count CLI versions and list each reported version once", async () => {
        // Setup
        const fixture = await setup();
        const root = await fixture.newOrg();
        const reportedAt = new Date();
        const reporting = async (cliVersion: string | null) => {
          const gateway = await newGateway(fixture, root.id);
          await fixture.gatewayStore.saveAgentReport(gateway.id, {
            capabilities: null,
            cliVersion,
            cliVersionReportedAt: reportedAt
          });
        };
        await reporting("0.43.9");
        await reporting("0.43.9");
        await reporting("devel");
        // A CLI before 0.43.131 identifies itself without a version; a gateway never seen by the CLI has neither.
        await reporting(null);
        await newGateway(fixture, root.id);

        // Action
        const { row } = await usageFor(fixture, root.id);

        // Assert
        expect(row).toMatchObject({
          gateways: 5,
          gatewaysWithUnreportedCliVersion: 1,
          gatewaysWithUnknownCliVersion: 1
        });
        expect([...(row?.cliVersions ?? [])].sort()).toEqual(["0.43.9", "devel"]);
      });

      test("should leave out a root org with no gateways", async () => {
        // Setup
        const fixture = await setup();
        const root = await fixture.newOrg();

        // Action
        const { row } = await usageFor(fixture, root.id);

        // Assert
        expect(row).toBeUndefined();
      });
    });
  });
};
