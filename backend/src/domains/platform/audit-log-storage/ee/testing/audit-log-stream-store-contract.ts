import { randomUUID } from "node:crypto";

import { AuditLogStream, LogProvider, StreamMode } from "../models/audit-log-stream";
import { AuditLogStreamProduct } from "../models/stream-filters";
import { TAuditLogStreamStore } from "../services/dependencies";

export type TAuditLogStreamStoreFixture = {
  store: TAuditLogStreamStore;
  // A stream row needs an org to point at.
  newOrgId: () => Promise<string>;
};

const newStream = (orgId: string, provider = LogProvider.Datadog) =>
  AuditLogStream.create({
    orgId,
    provider,
    encryptedCredentials: Buffer.from(`credentials-of-${orgId}`),
    filters: { products: [AuditLogStreamProduct.PAM], pamSessionActivity: { includeOutput: false } }
  });

const withoutDates = (stream: AuditLogStream | null) => {
  if (!stream) return stream;
  const { createdAt, updatedAt, ...rest } = stream.toJSON();
  return rest;
};

const ids = (streams: AuditLogStream[]) => streams.map((stream) => stream.id).sort();

export const describeAuditLogStreamStoreContract = (
  name: string,
  setup: () => Promise<TAuditLogStreamStoreFixture>
) => {
  describe(`${name}`, () => {
    test("should insert a stream and find it by id", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const stream = newStream(await newOrgId());

      // Action
      const inserted = await store.insert(stream);
      const found = await store.findById(stream.id);
      const locked = await store.findByIdForUpdate(stream.id);

      // Assert
      expect(withoutDates(inserted)).toEqual(withoutDates(stream));
      expect(found?.toJSON()).toEqual(inserted.toJSON());
      expect(locked?.toJSON()).toEqual(inserted.toJSON());
      expect(inserted.streamMode).toBe(StreamMode.Batch);
    });

    test("should keep null filters as null", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const stream = AuditLogStream.create({
        orgId: await newOrgId(),
        provider: LogProvider.Splunk,
        encryptedCredentials: Buffer.from("c"),
        filters: null
      });

      // Action
      const inserted = await store.insert(stream);

      // Assert
      expect(inserted.toJSON().filters).toBeNull();
      expect(inserted.filters.matches(null)).toBe(true);
    });

    test("should list streams by org and by orgs, find them in their org, and find them by id across orgs", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const [orgId, otherOrgId, emptyOrgId] = [await newOrgId(), await newOrgId(), await newOrgId()];
      const first = await store.insert(newStream(orgId));
      const second = await store.insert(newStream(orgId, LogProvider.Custom));
      const other = await store.insert(newStream(otherOrgId));

      // Action
      const byOrg = await store.listByOrg(orgId);
      const byOrgs = await store.listByOrgIds([orgId, otherOrgId, emptyOrgId]);
      const inOrg = await store.findManyInOrg({ ids: [first.id, other.id], orgId });
      const byIds = await store.findManyByIds([first.id, other.id, randomUUID()]);

      // Assert
      expect(ids(byOrg)).toEqual(ids([first, second]));
      expect(ids(byOrgs)).toEqual(ids([first, second, other]));
      expect(ids(inOrg)).toEqual([first.id]);
      expect(ids(byIds)).toEqual(ids([first, other]));
      expect(await store.listByOrgIds([])).toEqual([]);
      expect(await store.findManyInOrg({ ids: [], orgId })).toEqual([]);
      expect(await store.findManyByIds([])).toEqual([]);
    });

    test("should replace credentials, reset health, and leave unset mode and filters alone", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const stream = await store.insert(newStream(await newOrgId()));
      await store.markFailing({ streamId: stream.id, errorMessage: "down" });
      const failing = await store.findById(stream.id);

      // Action
      const updated = await store.update(failing!.reconfigure({ encryptedCredentials: Buffer.from("new") }));

      // Assert
      expect(updated?.encryptedCredentials.toString()).toBe("new");
      expect(updated?.failingSince).toBeNull();
      expect(updated?.lastDeliveryError).toBeNull();
      expect(updated?.streamMode).toBe(stream.streamMode);
      expect(updated?.toJSON().filters).toEqual(stream.toJSON().filters);
    });

    test("should set mode and filters when given, and clear filters with null", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const stream = await store.insert(newStream(await newOrgId()));

      // Action
      const changed = await store.update(
        stream.reconfigure({
          encryptedCredentials: Buffer.from("c"),
          streamMode: StreamMode.Single,
          filters: { products: [AuditLogStreamProduct.KMS] }
        })
      );
      const cleared = await store.update(
        changed!.reconfigure({ encryptedCredentials: Buffer.from("c"), filters: null })
      );

      // Assert
      expect(changed?.streamMode).toBe(StreamMode.Single);
      expect(changed?.toJSON().filters).toEqual({ products: [AuditLogStreamProduct.KMS] });
      expect(cleared?.toJSON().filters).toBeNull();
    });

    test("should answer null for a stream that is gone", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const stream = await store.insert(newStream(await newOrgId()));

      // Action
      const deleted = await store.deleteById(stream.id);

      // Assert
      expect(deleted?.id).toBe(stream.id);
      expect(await store.findById(stream.id)).toBeNull();
      expect(await store.deleteById(stream.id)).toBeNull();
      expect(await store.update(stream.reconfigure({ encryptedCredentials: Buffer.from("c") }))).toBeNull();
    });

    test("should answer failingSince only on the healthy to failing edge", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const stream = await store.insert(newStream(await newOrgId()));

      // Action
      const first = await store.markFailing({ streamId: stream.id, errorMessage: "first" });
      const second = await store.markFailing({ streamId: stream.id, errorMessage: "second" });
      const failing = await store.findById(stream.id);

      // Assert
      expect(first).toBeInstanceOf(Date);
      expect(second).toBeNull();
      expect(failing?.failingSince?.getTime()).toBe(first?.getTime());
      expect(failing?.lastDeliveryError).toBe("second");
    });

    test("should clear a failing stream and leave a healthy one alone", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const failing = await store.insert(newStream(await newOrgId()));
      const healthy = await store.insert(newStream(await newOrgId()));
      await store.markFailing({ streamId: failing.id, errorMessage: "down" });

      // Action
      await store.clearFailing(failing.id);
      await store.clearFailing(healthy.id);

      // Assert
      const cleared = await store.findById(failing.id);
      expect(cleared?.failingSince).toBeNull();
      expect(cleared?.lastDeliveryError).toBeNull();
      expect((await store.findById(healthy.id))?.toJSON()).toEqual(healthy.toJSON());
    });
  });
};
