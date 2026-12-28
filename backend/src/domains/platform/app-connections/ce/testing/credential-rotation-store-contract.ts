import { randomUUID } from "node:crypto";

import { AppConnection } from "../models/app-connection";
import { AppConnectionProvider } from "../models/app-connection-enums";
import { ConnectionScope } from "../models/connection-scope";
import {
  AppConnectionCredentialRotationStatus,
  AppConnectionCredentialRotationStrategy
} from "../models/credential-rotation/app-connection-credential-rotation-enums";
import { CredentialRotation } from "../models/credential-rotation/credential-rotation";
import { GatewayRoute } from "../models/gateway-route";
import { LdapConnectionMethod } from "../models/providers/ldap/ldap-connection-enums";
import { TAppConnectionStore, TCredentialRotationStore } from "../services/dependencies";

export type TCredentialRotationStoreHarness = {
  store: TCredentialRotationStore;
  // A rotation belongs to a connection, which has to exist first.
  connectionStore: TAppConnectionStore;
  // Postgres needs a real org row behind this id.
  newOrg: () => Promise<string>;
};

const TIMING = { isDevelopmentMode: false, isTestMode: false };
const CREATED_AT = new Date("2026-12-10T05:00:00.000Z");

const rotationFor = (connectionId: string) =>
  CredentialRotation.create({
    connectionId,
    strategy: AppConnectionCredentialRotationStrategy.LdapPassword,
    encryptedStrategyConfig: Buffer.from("config"),
    encryptedGeneratedCredentials: Buffer.from("generated"),
    rotationInterval: 7,
    rotateAtUtc: { hours: 3, minutes: 0 },
    now: CREATED_AT,
    timing: TIMING
  });

export const describeCredentialRotationStoreContract = (
  name: string,
  setup: () => Promise<TCredentialRotationStoreHarness>
) => {
  describe(`${name} (contract)`, () => {
    const newConnection = async (
      { connectionStore, newOrg }: TCredentialRotationStoreHarness,
      { isAutoRotationEnabled = true }: { isAutoRotationEnabled?: boolean } = {}
    ) => {
      const orgId = await newOrg();
      const connection = await connectionStore.insert(
        AppConnection.create({
          name: `connection-${randomUUID()}`,
          provider: AppConnectionProvider.LDAP,
          method: LdapConnectionMethod.SimpleBind,
          scope: ConnectionScope.of({ orgId }),
          route: GatewayRoute.of({}),
          encryptedCredentials: Buffer.from("credentials"),
          encryptedConfiguration: null,
          isAutoRotationEnabled
        })
      );
      return connection.toJSON();
    };

    test("reads back every field it inserted", async () => {
      const harness = await setup();
      const connection = await newConnection(harness);
      const rotation = rotationFor(connection.id);

      await harness.store.insert(rotation);

      const { createdAt, updatedAt, ...stored } = (await harness.store.findByConnectionId(connection.id))!.toJSON();
      const { createdAt: _c, updatedAt: _u, ...inserted } = rotation.toJSON();
      expect(stored).toEqual(inserted);
      expect(stored).toMatchObject({
        rotateAtUtc: { hours: 3, minutes: 0 },
        rotationStatus: AppConnectionCredentialRotationStatus.Success,
        encryptedLastRotationMessage: null,
        lastRotationJobId: null,
        nextRotationAt: new Date("2026-12-18T03:00:00.000Z")
      });
      expect(await harness.store.findByConnectionId(randomUUID())).toBeNull();
    });

    test("reads a rotation with what a run needs from its connection", async () => {
      const harness = await setup();
      const connection = await newConnection(harness, { isAutoRotationEnabled: false });
      const rotation = await harness.store.insert(rotationFor(connection.id));

      const found = await harness.store.findByIdWithConnection(rotation.id);

      expect(found?.rotation.id).toBe(rotation.id);
      expect(found?.connection.toJSON()).toEqual((await harness.connectionStore.findById(connection.id))?.toJSON());
      expect(found?.connection.isAutoRotationEnabled).toBe(false);
      expect(await harness.store.findByIdWithConnection(randomUUID())).toBeNull();
    });

    test("lists a connection with its rotation", async () => {
      const harness = await setup();
      const connection = await newConnection(harness);
      const rotation = await harness.store.insert(rotationFor(connection.id));

      const [listed] = await harness.connectionStore.listWithDetails({ orgId: connection.orgId });

      expect(listed.connection.toJSON()).toEqual(connection);
      expect(listed.rotation?.toJSON()).toEqual(rotation.toJSON());
    });

    test("saves a schedule change and leaves the other fields alone", async () => {
      const harness = await setup();
      const connection = await newConnection(harness);
      const rotation = await harness.store.insert(rotationFor(connection.id));

      rotation.reschedule({ rotateAtUtc: { hours: 8, minutes: 15 } }, CREATED_AT, TIMING);
      await harness.store.save(rotation);

      expect((await harness.store.findByConnectionId(connection.id))?.toJSON()).toMatchObject({
        rotationInterval: 7,
        rotateAtUtc: { hours: 8, minutes: 15 },
        encryptedGeneratedCredentials: Buffer.from("generated"),
        nextRotationAt: new Date("2026-12-17T08:15:00.000Z")
      });
    });

    test("saves a pause and a failure", async () => {
      const harness = await setup();
      const connection = await newConnection(harness);
      const rotation = await harness.store.insert(rotationFor(connection.id));
      const attemptedAt = new Date("2026-12-14T10:00:00.000Z");

      rotation.pause();
      rotation.recordFailure({
        now: attemptedAt,
        jobId: "job-1",
        isAutoRotationEnabled: false,
        isManualRotation: false,
        timing: TIMING,
        encryptedMessage: Buffer.from("refused")
      });
      await harness.store.save(rotation);

      expect((await harness.store.findByConnectionId(connection.id))?.toJSON()).toMatchObject({
        rotationStatus: AppConnectionCredentialRotationStatus.Failed,
        lastRotationAttemptedAt: attemptedAt,
        lastRotatedAt: CREATED_AT,
        lastRotationJobId: "job-1",
        encryptedLastRotationMessage: Buffer.from("refused"),
        nextRotationAt: null
      });
    });

    test("saving with nothing changed writes nothing", async () => {
      const harness = await setup();
      const connection = await newConnection(harness);
      const rotation = await harness.store.insert(rotationFor(connection.id));

      await harness.store.save(rotation);

      expect((await harness.store.findByConnectionId(connection.id))?.toJSON().rotationInterval).toBe(7);
    });

    test("lists rotations due by a time, only where the connection still auto rotates", async () => {
      const harness = await setup();
      const due = await harness.store.insert(rotationFor((await newConnection(harness)).id));
      const disabled = await harness.store.insert(
        rotationFor((await newConnection(harness, { isAutoRotationEnabled: false })).id)
      );
      const paused = await harness.store.insert(rotationFor((await newConnection(harness)).id));
      paused.pause();
      await harness.store.save(paused);

      const ids = (await harness.store.listDue(new Date("2026-12-18T03:00:00.000Z"))).map((rotation) => rotation.id);

      expect(ids).toContain(due.id);
      expect(ids).not.toContain(disabled.id);
      expect(ids).not.toContain(paused.id);
      expect(
        (await harness.store.listDue(new Date("2026-12-18T02:59:59.000Z"))).map((rotation) => rotation.id)
      ).not.toContain(due.id);
    });
  });
};
