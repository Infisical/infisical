import { describe, expect, it, vi } from "vitest";

import { SecretType } from "@app/db/schemas";

import { countSecretReferences } from "../secret-v2-bridge/secret-reference-fns";
import { secretServiceFactory } from "./secret-service";

vi.mock("../secret-v2-bridge/secret-reference-fns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../secret-v2-bridge/secret-reference-fns")>();
  return { ...actual, countSecretReferences: vi.fn(actual.countSecretReferences) };
});

const PAST_CHECK = "the update got past the reference limit";
const LIMIT_MESSAGE = "holds more than 100 secret references";
const references = (count: number) => Array.from({ length: count }, (_, i) => `\${K${i}}`).join("");

// Answers every dependency the reference check does not use; `then` stays undefined so it is never awaited as a promise.
const autoMock: unknown = new Proxy(() => undefined, {
  get: (_target, prop) => (prop === "then" ? undefined : autoMock),
  apply: () => Promise.resolve(undefined)
});

const makeService = (storedValue?: string) => {
  const findOne = vi.fn(async () =>
    storedValue === undefined ? undefined : { encryptedValue: Buffer.from(storedValue) }
  );
  const findBySecretPath = vi.fn(async () => ({ id: "folder" }));
  const overrides: Record<string, unknown> = {
    projectBotService: { getBotKey: async () => ({ shouldUseSecretV2Bridge: true, botKey: undefined }) },
    kmsDataKeyService: {
      createCipherPairWithDataKey: async () => ({
        decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
      })
    },
    folderDAL: { findBySecretPath },
    secretV2BridgeDAL: { findOne },
    // The first thing each update does after the check; failing here shows the check let the update through.
    projectDAL: {
      findById: async () => {
        throw new Error(PAST_CHECK);
      }
    },
    permissionService: {
      getProjectPermission: async () => {
        throw new Error(PAST_CHECK);
      }
    }
  };
  const deps = new Proxy(overrides, { get: (target, prop: string) => (prop in target ? target[prop] : autoMock) });
  return { service: secretServiceFactory(deps as never), findOne, findBySecretPath };
};

const updateOne = (service: ReturnType<typeof makeService>["service"], secretValue: string, type = SecretType.Shared) =>
  service.updateSecretRaw({
    secretName: "SCRIPT",
    secretValue,
    type,
    projectId: "project",
    environment: "dev",
    secretPath: "/app",
    actorId: "user",
    actor: "user",
    actorOrgId: "org",
    actorAuthMethod: null
  } as never);

describe("secretServiceFactory reference limit on update", () => {
  it("accepts an update that resends a value stored over the limit unchanged", async () => {
    const { service } = makeService(references(150));
    await expect(updateOne(service, references(150))).rejects.toThrow(PAST_CHECK);
  });

  it("accepts an update that removes references from a value stored over the limit", async () => {
    const { service } = makeService(references(150));
    await expect(updateOne(service, references(120))).rejects.toThrow(PAST_CHECK);
  });

  it("refuses an update that adds references to a value stored over the limit", async () => {
    const { service } = makeService(references(150));
    await expect(updateOne(service, references(151))).rejects.toThrow(LIMIT_MESSAGE);
  });

  it("refuses an update over the limit when the stored value is under it", async () => {
    const { service } = makeService(references(50));
    await expect(updateOne(service, references(101))).rejects.toThrow(LIMIT_MESSAGE);
  });

  it("refuses an update over the limit when no value is stored", async () => {
    const { service } = makeService(undefined);
    await expect(updateOne(service, references(101))).rejects.toThrow(LIMIT_MESSAGE);
  });

  it("stops scanning an oversized new value one match past the stored value's count", async () => {
    const { service } = makeService(references(50));
    const oversized = `\${K}`.repeat(170_000);
    vi.mocked(countSecretReferences).mockClear();
    await expect(updateOne(service, oversized)).rejects.toThrow(LIMIT_MESSAGE);
    const scansOfNewValue = vi
      .mocked(countSecretReferences)
      .mock.results.filter((_result, index) => vi.mocked(countSecretReferences).mock.calls[index][0] === oversized);
    expect(scansOfNewValue.map((result) => result.value as number)).toEqual([101, 51]);
  });

  it("does not read the stored value for an update within the limit", async () => {
    const { service, findOne } = makeService(references(150));
    await expect(updateOne(service, references(100))).rejects.toThrow(PAST_CHECK);
    expect(findOne).not.toHaveBeenCalled();
  });

  it("compares a personal secret against the actor's own override", async () => {
    const { service, findOne } = makeService(references(150));
    await expect(updateOne(service, references(150), SecretType.Personal)).rejects.toThrow(PAST_CHECK);
    expect(findOne).toHaveBeenCalledWith({
      folderId: "folder",
      key: "SCRIPT",
      type: SecretType.Personal,
      userId: "user"
    });
  });

  it("compares each batch entry against the stored value in its own folder", async () => {
    const { service, findBySecretPath } = makeService(references(150));
    await expect(
      service.updateManySecretsRaw({
        projectId: "project",
        environment: "dev",
        secretPath: "/app",
        secrets: [
          { secretKey: "IN_APP", secretValue: references(150) },
          { secretKey: "ELSEWHERE", secretValue: references(150), secretPath: "/other" }
        ],
        actorId: "user",
        actor: "user",
        actorOrgId: "org",
        actorAuthMethod: null
      } as never)
    ).rejects.toThrow(PAST_CHECK);
    expect(findBySecretPath.mock.calls.map((call) => (call as unknown[])[2])).toEqual(["/app", "/other"]);
  });

  it("refuses a batch when one entry adds references past the limit", async () => {
    const { service } = makeService(references(150));
    await expect(
      service.updateManySecretsRaw({
        projectId: "project",
        environment: "dev",
        secretPath: "/app",
        secrets: [
          { secretKey: "UNCHANGED", secretValue: references(150) },
          { secretKey: "GROWN", secretValue: references(151) }
        ],
        actorId: "user",
        actor: "user",
        actorOrgId: "org",
        actorAuthMethod: null
      } as never)
    ).rejects.toThrow("The value of secret 'GROWN' holds more than 100 secret references");
  });
});
