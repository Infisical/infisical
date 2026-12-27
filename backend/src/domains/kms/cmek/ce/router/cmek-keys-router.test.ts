import Fastify from "fastify";

import { ProjectMembershipRole } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { FakeAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/testing/fake-audit-log-recorder-service";
import { KmsKeyUsage } from "@app/domains/platform/kms-core/ce/module";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { HmacAlgorithm } from "@app/lib/crypto/hmac";
import { fastifyErrHandler } from "@app/server/plugins/error-handler";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { buildCmek } from "../testing/build-cmek";
import { registerCmekKeysRouter } from "./cmek-keys-router";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ OTEL_TELEMETRY_COLLECTION_ENABLED: false }),
  getOriginalConfig: () => ({})
}));

vi.mock("@app/server/plugins/auth/verify-auth", () => ({ verifyAuth: () => async () => {} }));

const setup = async () => {
  const cmek = buildCmek();
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(fastifyErrHandler);
  const actor = cmek.newActor(ProjectMembershipRole.Admin);
  app.decorateRequest("actor", null as never);
  app.addHook("onRequest", async (req) => {
    (req as unknown as { actor: TActorContext }).actor = actor;
  });
  const deps = {
    cmekKeysService: cmek.cmekKeysService,
    auditLogRecorderService: new FakeAuditLogRecorderService(),
    telemetry: { record: vi.fn() },
    siteUrl: "https://kms.example.com"
  };
  await app.register(async (server) => registerCmekKeysRouter(server as never, deps));
  await app.ready();
  const call = async (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) => {
    const response = await app.inject({ method, url, payload });
    return { status: response.statusCode, body: response.json<Record<string, unknown>>() };
  };
  return { ...cmek, call };
};

const messagesOf = (body: Record<string, unknown>) => (body.message as { message: string }[]).map((i) => i.message);

describe("CMEK keys router algorithms", () => {
  test.each([
    {
      keyUsage: KmsKeyUsage.ENCRYPT_DECRYPT,
      algorithm: HmacAlgorithm.HMAC_SHA_256,
      onCreate: "algorithm must be a valid symmetric encryption algorithm. Valid options are: aes-256-gcm, aes-128-gcm",
      onImport: "algorithm must be a symmetric algorithm for encrypt-decrypt keys"
    },
    {
      keyUsage: KmsKeyUsage.SIGN_VERIFY,
      algorithm: SymmetricKeyAlgorithm.AES_GCM_256,
      onCreate:
        "algorithm must be a valid asymmetric sign-verify algorithm. Valid options are: RSA_2048, RSA_4096, ECC_NIST_P256, ECC_NIST_P384, ECC_NIST_P521, ED25519, ML_DSA_44, ML_DSA_65, ML_DSA_87",
      onImport: "algorithm must be an asymmetric algorithm for sign-verify keys"
    },
    {
      keyUsage: KmsKeyUsage.GENERATE_VERIFY_MAC,
      algorithm: SymmetricKeyAlgorithm.AES_GCM_256,
      onCreate:
        "algorithm must be a valid HMAC algorithm. Valid options are: HMAC_SHA_1, HMAC_SHA_224, HMAC_SHA_256, HMAC_SHA_384, HMAC_SHA_512",
      onImport: "algorithm must be an HMAC algorithm for generate-verify-mac keys"
    },
    {
      keyUsage: KmsKeyUsage.ENCAPSULATE_DECAPSULATE,
      algorithm: SymmetricKeyAlgorithm.AES_GCM_256,
      onCreate: "algorithm must be a valid KEM algorithm. Valid options are: ML_KEM_512, ML_KEM_768, ML_KEM_1024",
      onImport: "algorithm must be a KEM algorithm for encapsulate-decapsulate keys"
    }
  ])("should say which algorithms $keyUsage keys take", async ({ keyUsage, algorithm, onCreate, onImport }) => {
    // Setup
    const { call, projectId } = await setup();
    const entry = { name: "key", keyUsage, algorithm };

    // Action
    const created = await call("POST", "/keys", { ...entry, projectId });
    const imported = await call("POST", "/keys/bulk-import", {
      projectId,
      keys: [{ ...entry, keyMaterial: Buffer.alloc(32).toString("base64") }]
    });

    // Assert
    expect([created.status, imported.status]).toEqual([422, 422]);
    expect(messagesOf(created.body)).toEqual([onCreate]);
    expect(messagesOf(imported.body)).toEqual([onImport]);
  });
});

describe("CMEK keys router responses", () => {
  test("should return the same fields of a key from every route", async () => {
    // Setup
    const { call, projectId } = await setup();
    const created = await call("POST", "/keys", { projectId, name: "payments" });
    const keyUrl = `/keys/${(created.body.key as { id: string }).id}`;

    // Action
    const responses = [
      created,
      await call("PATCH", keyUrl, { description: "Card data" }),
      await call("GET", keyUrl),
      await call("GET", `/keys/key-name/payments?projectId=${projectId}`),
      await call("POST", `${keyUrl}/rotate`),
      await call("GET", `/keys?projectId=${projectId}`),
      await call("DELETE", keyUrl)
    ];

    // Assert
    const keys = responses.map(({ body }) => (body.key ?? (body.keys as unknown[])[0]) as object);
    expect(responses.map(({ status }) => status)).toEqual(responses.map(() => 200));
    keys.forEach((key) =>
      expect(Object.keys(key).sort()).toEqual([
        "algorithm",
        "createdAt",
        "description",
        "encryptionAlgorithm",
        "hasDeleteProtection",
        "id",
        "isDisabled",
        "isExportable",
        "isPublicKeyPublished",
        "jwksUrl",
        "keyUsage",
        "kid",
        "kmipMetadata",
        "name",
        "orgId",
        "projectId",
        "updatedAt",
        "version"
      ])
    );
  });
});
