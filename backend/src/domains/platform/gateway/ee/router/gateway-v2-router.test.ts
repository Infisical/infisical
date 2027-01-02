import Fastify, { FastifyInstance } from "fastify";
import { vi } from "vitest";

import { AuthMode } from "@app/lib/auth/actor-types";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "@app/server/plugins/fastify-zod";

import { registerGatewayV2Router } from "./gateway-v2-router";

const URL = "/api/v2/gateways";

describe("gateway heartbeat route", () => {
  let app: FastifyInstance | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  // The route's schema drops a capability it doesn't list, and the platform then never sees it
  test("passes on every capability the gateway reports", async () => {
    const heartbeat = vi.fn().mockResolvedValue(undefined);
    app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.addHook("onRequest", async (req) => {
      Object.assign(req, { auth: { authMode: AuthMode.GATEWAY_ACCESS_TOKEN }, actor: {} });
    });
    await app.register(registerGatewayV2Router as never, {
      prefix: URL,
      gatewayService: { heartbeat },
      auditLogRecorderService: {},
      cliReleaseReader: {}
    });
    await app.ready();

    const capabilities = {
      pkcs11: true,
      pkcs11MlDsa: true,
      pkcs11MlDsaContext: true,
      sessionLogMaskingBuiltInDetection: true,
      clickhouseNativeProtocol: true,
      azureBlobRecording: true,
      outputMasking: true,
      columnMasking: true,
      maxRowsReturned: true,
      pamWebAccess: true,
      certificateScan: true,
      windowsCertificateScan: true,
      adcsKerberos: true,
      kubernetesCertificateScan: true,
      iacRuns: true,
      supported_account_types: ["postgres", "ssh"]
    };
    const res = await app.inject({ method: "POST", url: `${URL}/heartbeat`, payload: { capabilities } });

    expect(res.statusCode).toBe(200);
    expect(heartbeat).toHaveBeenCalledWith(expect.objectContaining({ capabilities }));
  });
});
