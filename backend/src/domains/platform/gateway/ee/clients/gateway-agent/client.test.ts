import http from "node:http";
import { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Pkcs11ErrorCode, WinRmRpcEndpoint } from "../../../ce/services/dependencies";
import { GatewayAgentClient } from "./client";

vi.mock("@app/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }
}));

// Stands up a throwaway HTTP server that impersonates the gateway agent's endpoints, so the client's response parsing
// (success, structured error, malformed body) is verified without a gateway.
describe("GatewayAgentClient", () => {
  const agent = new GatewayAgentClient();
  let server: http.Server;
  let port: number;
  let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;

  beforeEach(async () => {
    server = http.createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  describe("testConnection", () => {
    const body = {
      mode: "postgres",
      username: "postgres",
      password: "postgres",
      database: "postgres"
    };

    it("returns ok on a 200 result response", async () => {
      let receivedBody = "";
      handler = (req, res) => {
        req.on("data", (c) => {
          receivedBody += c;
        });
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: { ok: true } }));
        });
      };

      const response = await agent.testConnection({
        port,
        body,
        timeoutMs: 5000
      });
      expect(response.ok).toBe(true);

      expect(JSON.parse(receivedBody)).toMatchObject({
        ...body,
        timeoutMs: 5000
      });
    });

    it("surfaces the gateway's structured error on a non-2xx response", async () => {
      handler = (_req, res) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "password authentication failed" }
          })
        );
      };

      const response = await agent.testConnection({
        port,
        body,
        timeoutMs: 5000
      });
      expect(response.ok).toBe(false);
      if (!response.ok) {
        expect(response.errorMessage).toBe("password authentication failed");
      }
    });

    it("falls back to a generic message when the error body is malformed", async () => {
      handler = (_req, res) => {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("upstream exploded");
      };

      const response = await agent.testConnection({
        port,
        body,
        timeoutMs: 5000
      });
      expect(response.ok).toBe(false);
      if (!response.ok) {
        expect(response.errorMessage).toContain("HTTP 500");
      }
    });
  });

  describe("certificateScan", () => {
    const scan = () =>
      agent.certificateScan({
        port,
        credentials: {
          authMethod: "password",
          username: "root",
          password: "secret"
        },
        request: {
          searchFolderPaths: ["/etc/ssl"],
          skipFolderPaths: [],
          maxFolderDepth: 8,
          maxFileSizeBytes: 1024,
          filePaths: [],
          keystorePasswords: []
        }
      });

    it("keeps a gateway error's kind and status and its text only as detail", async () => {
      handler = (_req, res) => {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "ssh: unable to authenticate", kind: "auth" }
          })
        );
      };

      expect(await scan()).toEqual({
        ok: false,
        status: 502,
        kind: "auth",
        detail: "ssh: unable to authenticate"
      });
    });

    it("returns a result as is", async () => {
      handler = (req, res) => {
        expect(req.url).toBe("/v1/scan-certificates");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: { files: [] } }));
      };

      expect(await scan()).toEqual({ ok: true, result: { files: [] } });
    });
  });
  const respondWith = (status: number, body: string) => {
    handler = (_req, res) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(body);
    };
  };

  describe("winRm", () => {
    const body = {} as Parameters<GatewayAgentClient["winRm"]>[0]["body"];

    it("returns the gateway's error and failure kind on a non-2xx response", async () => {
      respondWith(502, JSON.stringify({ error: { message: "access denied", kind: "auth" } }));

      const response = await agent.winRm({ port, endpoint: WinRmRpcEndpoint.Test, body });

      expect(response).toEqual({ ok: false, status: 502, errorMessage: "access denied", kind: "auth" });
    });

    it("answers 413 instead of throwing when the response exceeds the size limit", async () => {
      respondWith(200, JSON.stringify({ result: "x".repeat(2048) }));

      const response = await agent.winRm({ port, endpoint: WinRmRpcEndpoint.Test, body, maxResponseBytes: 1024 });

      expect(response).toEqual({
        ok: false,
        status: 413,
        errorMessage: "WinRM RPC response exceeded 1024 bytes",
        kind: null
      });
    });
  });

  describe("pkcs11", () => {
    const body = {} as Parameters<GatewayAgentClient["pkcs11"]>[0]["body"];

    it("reports an outdated gateway when the endpoint is missing", async () => {
      respondWith(404, "");

      const response = await agent.pkcs11({ port, endpoint: "/v1/sign", body });

      expect(response).toEqual({
        ok: false,
        status: 404,
        errorCode: Pkcs11ErrorCode.UnsupportedGatewayVersion,
        errorMessage: "This gateway version does not support this operation. Update the gateway to the latest version."
      });
    });

    it("returns the gateway's error code and message", async () => {
      respondWith(400, JSON.stringify({ error: { code: "key_not_found", message: "no such key" } }));

      const response = await agent.pkcs11({ port, endpoint: "/v1/sign", body });

      expect(response).toEqual({
        ok: false,
        status: 400,
        errorCode: Pkcs11ErrorCode.KeyNotFound,
        errorMessage: "no such key"
      });
    });
  });

  describe("adcs", () => {
    const body = {} as Parameters<GatewayAgentClient["adcs"]>[0]["body"];

    it("keeps only well-formed error code and details", async () => {
      respondWith(502, JSON.stringify({ error: { message: "denied", code: "CERTSRV_E_DENIED", details: ["x"] } }));

      const response = await agent.adcs({ port, endpoint: "/v1/enroll", body });

      expect(response).toEqual({
        ok: false,
        status: 502,
        errorMessage: "denied",
        errorCode: "CERTSRV_E_DENIED",
        errorDetails: undefined
      });
    });

    it("returns the result on success", async () => {
      respondWith(200, JSON.stringify({ result: { requestId: 7 } }));

      const response = await agent.adcs<{ requestId: number }>({ port, endpoint: "/v1/enroll", body });

      expect(response).toEqual({ ok: true, status: 200, result: { requestId: 7 } });
    });
  });
});
