import { randomUUID } from "node:crypto";

import { TProjectKeyStore } from "../services/dependencies";

type TProjectKeyStoreHarness = {
  store: TProjectKeyStore;
  // A project whose key columns are empty.
  newProject: () => Promise<{ projectId: string; orgId: string }>;
  // A KMS key the project columns may point at (a foreign key on Postgres).
  newKmsKeyId: (orgId: string) => Promise<string>;
  scheduleDeletion: (projectId: string) => Promise<void>;
};

export const describeProjectKeyStoreContract = (name: string, setup: () => Promise<TProjectKeyStoreHarness>) => {
  describe(`${name} project key store contract`, () => {
    const projectWithKey = async (harness: TProjectKeyStoreHarness) => {
      const { projectId, orgId } = await harness.newProject();
      const kmsKeyId = await harness.newKmsKeyId(orgId);
      const key = (await harness.store.find(projectId))!;
      key.assignKmsKey(kmsKeyId);
      key.assignDataKey(Buffer.from("data-key"));
      await harness.store.claimKmsKey(key);
      await harness.store.claimDataKey(key);
      return { projectId, orgId, kmsKeyId };
    };

    test("should return null for a project that does not exist", async () => {
      const { store } = await setup();

      expect(await store.find(randomUUID())).toBeNull();
    });

    test("should return a project with no keys yet", async () => {
      const { store, newProject } = await setup();
      const { projectId, orgId } = await newProject();

      const key = await store.find(projectId);

      expect(key?.toJSON()).toEqual({
        projectId,
        orgId,
        kmsKeyId: null,
        encryptedDataKey: null,
        certificateKmsKeyId: null
      });
    });

    test("should claim the KMS key, the data key and the certificate key", async () => {
      const harness = await setup();
      const { store, newProject, newKmsKeyId } = harness;
      const { projectId, orgId } = await newProject();
      const kmsKeyId = await newKmsKeyId(orgId);
      const certificateKmsKeyId = await newKmsKeyId(orgId);
      const key = (await store.find(projectId))!;
      key.assignKmsKey(kmsKeyId);
      key.assignDataKey(Buffer.from("data-key"));
      key.assignCertificateKey(certificateKmsKeyId);

      const results = [
        await store.claimKmsKey(key),
        await store.claimDataKey(key),
        await store.claimCertificateKey(key)
      ];

      expect(results).toEqual([true, true, true]);
      expect((await store.find(projectId))?.toJSON()).toEqual({
        projectId,
        orgId,
        kmsKeyId,
        encryptedDataKey: Buffer.from("data-key"),
        certificateKmsKeyId
      });
    });

    test("should refuse to claim a column that is already set", async () => {
      const { store, newProject, newKmsKeyId } = await setup();
      const { projectId, orgId } = await newProject();
      const winnerKmsKeyId = await newKmsKeyId(orgId);
      const loserKmsKeyId = await newKmsKeyId(orgId);
      const winnerCertificateKeyId = await newKmsKeyId(orgId);
      const loserCertificateKeyId = await newKmsKeyId(orgId);
      const winner = (await store.find(projectId))!;
      const loser = (await store.find(projectId))!;
      winner.assignKmsKey(winnerKmsKeyId);
      winner.assignDataKey(Buffer.from("winner"));
      winner.assignCertificateKey(winnerCertificateKeyId);
      loser.assignKmsKey(loserKmsKeyId);
      loser.assignDataKey(Buffer.from("loser"));
      loser.assignCertificateKey(loserCertificateKeyId);
      await store.claimKmsKey(winner);
      await store.claimDataKey(winner);
      await store.claimCertificateKey(winner);

      const results = [
        await store.claimKmsKey(loser),
        await store.claimDataKey(loser),
        await store.claimCertificateKey(loser)
      ];

      expect(results).toEqual([false, false, false]);
      expect((await store.find(projectId))?.toJSON()).toEqual({
        projectId,
        orgId,
        kmsKeyId: winnerKmsKeyId,
        encryptedDataKey: Buffer.from("winner"),
        certificateKmsKeyId: winnerCertificateKeyId
      });
    });

    test("should refuse to claim a column the key has not been assigned", async () => {
      const { store, newProject } = await setup();
      const { projectId } = await newProject();
      const key = (await store.find(projectId))!;

      await expect(store.claimKmsKey(key)).rejects.toThrow();
      await expect(store.claimDataKey(key)).rejects.toThrow();
      await expect(store.claimCertificateKey(key)).rejects.toThrow();
      expect((await store.find(projectId))?.toJSON()).toMatchObject({
        kmsKeyId: null,
        encryptedDataKey: null,
        certificateKmsKeyId: null
      });
    });

    test("should switch the key when the project still uses the expected one", async () => {
      const harness = await setup();
      const { projectId, orgId, kmsKeyId } = await projectWithKey(harness);
      const newKmsKeyId = await harness.newKmsKeyId(orgId);
      const key = (await harness.store.find(projectId))!;
      const previous = key.switchTo(newKmsKeyId, Buffer.from("rewrapped"));

      const switched = await harness.store.switchKey(key, previous);

      expect(previous).toBe(kmsKeyId);
      expect(switched).toBe(true);
      const stored = (await harness.store.find(projectId))?.toJSON();
      expect(stored?.kmsKeyId).toBe(newKmsKeyId);
      expect(stored?.encryptedDataKey).toEqual(Buffer.from("rewrapped"));
    });

    test("should fail the switch when the expected key differs and leave the row unchanged", async () => {
      const harness = await setup();
      const { projectId, orgId, kmsKeyId } = await projectWithKey(harness);
      const otherKmsKeyId = await harness.newKmsKeyId(orgId);
      const key = (await harness.store.find(projectId))!;
      key.switchTo(otherKmsKeyId, Buffer.from("rewrapped"));

      const switched = await harness.store.switchKey(key, randomUUID());

      expect(switched).toBe(false);
      const stored = (await harness.store.find(projectId))?.toJSON();
      expect(stored?.kmsKeyId).toBe(kmsKeyId);
      expect(stored?.encryptedDataKey).toEqual(Buffer.from("data-key"));
    });

    test("should save the key and data key unconditionally", async () => {
      const harness = await setup();
      const { projectId, orgId } = await projectWithKey(harness);
      const restoredKmsKeyId = await harness.newKmsKeyId(orgId);
      const key = (await harness.store.find(projectId))!;
      key.switchTo(restoredKmsKeyId, Buffer.from("restored"));

      await harness.store.save(key);

      const stored = (await harness.store.find(projectId))?.toJSON();
      expect(stored?.kmsKeyId).toBe(restoredKmsKeyId);
      expect(stored?.encryptedDataKey).toEqual(Buffer.from("restored"));
    });

    test("should not find a project scheduled for deletion", async () => {
      const harness = await setup();
      const { projectId } = await harness.newProject();
      await harness.scheduleDeletion(projectId);

      expect(await harness.store.find(projectId)).toBeNull();
    });

    test("should report a key used as a project key, certificate key or by a project pending deletion", async () => {
      const harness = await setup();
      const { store } = harness;
      const { projectId, orgId, kmsKeyId } = await projectWithKey(harness);
      const certificateKmsKeyId = await harness.newKmsKeyId(orgId);
      const certificateKey = (await store.find(projectId))!;
      certificateKey.assignCertificateKey(certificateKmsKeyId);
      await store.claimCertificateKey(certificateKey);
      const unused = await harness.newKmsKeyId(orgId);
      await harness.scheduleDeletion(projectId);

      expect(await store.referencesKey(kmsKeyId)).toBe(true);
      expect(await store.referencesKey(certificateKmsKeyId)).toBe(true);
      expect(await store.referencesKey(unused)).toBe(false);
    });

    test("should find the wrapped data key of a project on the key", async () => {
      const harness = await setup();
      const { kmsKeyId } = await projectWithKey(harness);
      const other = await harness.newProject();
      const otherKmsKeyId = await harness.newKmsKeyId(other.orgId);
      const otherKey = (await harness.store.find(other.projectId))!;
      otherKey.assignKmsKey(otherKmsKeyId);
      otherKey.assignDataKey(Buffer.from("other-data-key"));
      await harness.store.claimKmsKey(otherKey);
      await harness.store.claimDataKey(otherKey);

      expect(await harness.store.findWrappedDataKeys(kmsKeyId)).toEqual([Buffer.from("data-key")]);
      expect(await harness.store.findWrappedDataKeys(otherKmsKeyId)).toEqual([Buffer.from("other-data-key")]);
    });

    test("should find no wrapped data key for a key no project uses, or uses only for certificates", async () => {
      const harness = await setup();
      const { projectId, orgId } = await projectWithKey(harness);
      const unused = await harness.newKmsKeyId(orgId);
      const certificateKmsKeyId = await harness.newKmsKeyId(orgId);
      const key = (await harness.store.find(projectId))!;
      key.assignCertificateKey(certificateKmsKeyId);
      await harness.store.claimCertificateKey(key);

      expect(await harness.store.findWrappedDataKeys(unused)).toEqual([]);
      expect(await harness.store.findWrappedDataKeys(certificateKmsKeyId)).toEqual([]);
    });

    test("should find no wrapped data key while the project on the key has none yet", async () => {
      const harness = await setup();
      const { projectId, orgId } = await harness.newProject();
      const kmsKeyId = await harness.newKmsKeyId(orgId);
      const key = (await harness.store.find(projectId))!;
      key.assignKmsKey(kmsKeyId);
      await harness.store.claimKmsKey(key);

      expect(await harness.store.findWrappedDataKeys(kmsKeyId)).toEqual([]);
    });

    test("should find the wrapped data key of one project on the key while another on it has none yet", async () => {
      const harness = await setup();
      const waiting = await harness.newProject();
      const kmsKeyId = await harness.newKmsKeyId(waiting.orgId);
      const waitingKey = (await harness.store.find(waiting.projectId))!;
      waitingKey.assignKmsKey(kmsKeyId);
      await harness.store.claimKmsKey(waitingKey);
      const ready = await harness.newProject();
      const readyKey = (await harness.store.find(ready.projectId))!;
      readyKey.assignKmsKey(kmsKeyId);
      readyKey.assignDataKey(Buffer.from("data-key"));
      await harness.store.claimKmsKey(readyKey);
      await harness.store.claimDataKey(readyKey);

      expect(await harness.store.findWrappedDataKeys(kmsKeyId)).toEqual([Buffer.from("data-key")]);
    });

    test("should find the wrapped data key of every project on the key", async () => {
      const harness = await setup();
      const { kmsKeyId } = await projectWithKey(harness);
      const second = await harness.newProject();
      const secondKey = (await harness.store.find(second.projectId))!;
      secondKey.assignKmsKey(kmsKeyId);
      secondKey.assignDataKey(Buffer.from("second-data-key"));
      await harness.store.claimKmsKey(secondKey);
      await harness.store.claimDataKey(secondKey);

      const found = await harness.store.findWrappedDataKeys(kmsKeyId);

      expect(found).toHaveLength(2);
      expect(found).toEqual(expect.arrayContaining([Buffer.from("data-key"), Buffer.from("second-data-key")]));
    });

    test("should find the wrapped data key of a project scheduled for deletion", async () => {
      const harness = await setup();
      const { projectId, kmsKeyId } = await projectWithKey(harness);
      await harness.scheduleDeletion(projectId);

      expect(await harness.store.findWrappedDataKeys(kmsKeyId)).toEqual([Buffer.from("data-key")]);
    });

    test("should find the wrapped data key under the key a project switched to, and none under the one it left", async () => {
      const harness = await setup();
      const { projectId, orgId, kmsKeyId } = await projectWithKey(harness);
      const newKmsKeyId = await harness.newKmsKeyId(orgId);
      const key = (await harness.store.find(projectId))!;
      await harness.store.switchKey(key, key.switchTo(newKmsKeyId, Buffer.from("rewrapped")));

      expect(await harness.store.findWrappedDataKeys(newKmsKeyId)).toEqual([Buffer.from("rewrapped")]);
      expect(await harness.store.findWrappedDataKeys(kmsKeyId)).toEqual([]);
    });

    test("should find a project's org, including a project scheduled for deletion", async () => {
      const { store, newProject, scheduleDeletion } = await setup();
      const live = await newProject();
      const pending = await newProject();
      await scheduleDeletion(pending.projectId);

      expect(await store.findOrgIdIncludingPendingDeletion(live.projectId)).toBe(live.orgId);
      expect(await store.findOrgIdIncludingPendingDeletion(pending.projectId)).toBe(pending.orgId);
      expect(await store.findOrgIdIncludingPendingDeletion(randomUUID())).toBeNull();
    });
  });
};
