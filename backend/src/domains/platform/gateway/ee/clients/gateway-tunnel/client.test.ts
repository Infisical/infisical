import net from "node:net";
import tls from "node:tls";

import * as x509 from "@peculiar/x509";
import forge from "node-forge";

import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { GATEWAY_IDENTITY_URI_PREFIX, GatewayProxyProtocol } from "../../../ce/services/dependencies";
import { TGatewayLoadCache } from "../../services/dependencies";
import { issueGatewayServerCertificate } from "../../services/helpers/gateway-certificate";
import { GatewayAttemptContext } from "./attempt-context";
import { GatewayTunnelClient } from "./client";

const tracker = vi.hoisted(() => ({
  channelOpened: vi.fn(),
  channelClosed: vi.fn(),
  markSuspect: vi.fn()
}));

// A real relayHost carries no port, but the fake relay needs an ephemeral one, and Node rejects a
// servername containing a colon. Dropping it verifies against the connected host instead.
vi.mock("node:tls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:tls")>();
  const connect = (options: tls.ConnectionOptions, callback?: () => void) =>
    actual.connect({ ...options, servername: undefined }, callback);
  const patched = { ...actual, connect };
  return { ...patched, default: patched };
});

vi.mock("@app/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const config = vi.hoisted(() => ({ isDevelopmentMode: true }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => config
}));

// Real relays are addressed by hostname and always reach the gateway on 8443, so the production
// implementation resolves the host and never sees a port. The fake relay needs an ephemeral one.
vi.mock("@app/lib/validator/validate-host", () => ({
  verifyHostInputValidity: ({ host }: { host: string }) => Promise.resolve([host.split(":")[0]])
}));

const GATEWAY_ID = "11111111-1111-1111-1111-111111111111";

const tunnelClient = new GatewayTunnelClient(tracker as unknown as TGatewayLoadCache, new GatewayAttemptContext());
const setupGatewayProxy = (options: Parameters<GatewayTunnelClient["openProxy"]>[0]) => tunnelClient.openProxy(options);

const freePort = async () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (!address || typeof address === "string") {
        probe.close();
        reject(new Error("no port"));
        return;
      }
      const { port } = address;
      probe.close(() => resolve(port));
    });
  });

// One keypair reused by every certificate: the test only needs a chain that validates, and forge's
// RSA generation is slow enough that three of them dominates the runtime of the whole file.
const keys = forge.pki.rsa.generateKeyPair(2048);

type TAltName = { type: number; value?: string; ip?: string };

const issue = ({ subject, isCa, altNames }: { subject: string; isCa?: boolean; altNames?: TAltName[] }) => {
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 3_600_000);
  const attrs = [{ name: "commonName", value: subject }];
  cert.setSubject(attrs);
  cert.setIssuer([{ name: "commonName", value: "test-ca" }]);
  const extensions: Record<string, unknown>[] = [{ name: "basicConstraints", cA: Boolean(isCa) }];
  if (altNames) extensions.push({ name: "subjectAltName", altNames });
  cert.setExtensions(extensions);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return forge.pki.certificateToPem(cert);
};

const keyPem = forge.pki.privateKeyToPem(keys.privateKey);
const caPem = issue({ subject: "test-ca", isCa: true });

type TFakeRelay = {
  relayHost: string;
  tunnelsOpened: () => number;
  tunnelsClosed: () => number;
  close: () => Promise<void>;
};

/**
 * Stands in for the relay plus the gateway behind it: an outer TLS listener whose accepted socket
 * carries a second, inner TLS server. That nesting is the part under test, because a tunnel is only
 * "open" from the gateway's point of view once the inner handshake completes.
 */
const startFakeRelay = async ({
  gatewayIdentity,
  gatewayCertificate
}: { gatewayIdentity?: string; gatewayCertificate?: { cert: string; key: string } } = {}): Promise<TFakeRelay> => {
  const port = await freePort();
  const relayHost = `127.0.0.1:${port}`;
  const altNames: TAltName[] = [
    { type: 2, value: "127.0.0.1" },
    { type: 7, ip: "127.0.0.1" }
  ];
  const serverCert = issue({ subject: "relay", altNames });
  const gatewayCert = gatewayIdentity
    ? issue({
        subject: "gateway",
        altNames: [...altNames, { type: 6, value: `${GATEWAY_IDENTITY_URI_PREFIX}${gatewayIdentity}` }]
      })
    : serverCert;

  let opened = 0;
  let closed = 0;
  const live = new Set<tls.TLSSocket>();

  const server = tls.createServer(
    { key: keyPem, cert: serverCert, ca: caPem, requestCert: true, rejectUnauthorized: false },
    (outer) => {
      live.add(outer);
      outer.on("close", () => live.delete(outer));
      const inner = new tls.TLSSocket(outer, {
        isServer: true,
        key: gatewayCertificate?.key ?? keyPem,
        cert: gatewayCertificate?.cert ?? gatewayCert,
        ca: caPem,
        requestCert: true,
        rejectUnauthorized: false,
        ALPNProtocols: ["infisical-tcp-proxy"]
      });
      inner.on("secure", () => {
        opened += 1;
      });
      // Echo, so a claimed tunnel can be shown to still carry traffic.
      inner.on("data", (chunk: Buffer) => inner.write(chunk));
      inner.on("error", () => {});
      inner.on("close", () => {
        closed += 1;
      });
      outer.on("error", () => {});
    }
  );

  await new Promise<void>((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  return {
    relayHost,
    tunnelsOpened: () => opened,
    tunnelsClosed: () => closed,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of live) socket.destroy();
        live.clear();
        server.close(() => resolve());
      })
  };
};

const clientCertPem = issue({ subject: "client" });

const argsFor = (relayHost: string) => ({
  gatewayId: GATEWAY_ID,
  protocol: GatewayProxyProtocol.Tcp,
  relayHost,
  gateway: { clientCertificate: clientCertPem, clientPrivateKey: keyPem, serverCertificateChain: caPem },
  relay: { clientCertificate: clientCertPem, clientPrivateKey: keyPem, serverCertificateChain: caPem }
});

const connectAndEcho = (port: number) =>
  new Promise<string>((resolve, reject) => {
    const socket: net.Socket = net.connect({ host: "127.0.0.1", port }, () => socket.write("ping"));
    socket.on("data", (chunk) => {
      resolve(chunk.toString());
      socket.end();
    });
    socket.on("error", reject);
    socket.setTimeout(5000, () => {
      socket.destroy();
      reject(new Error("echo timed out"));
    });
  });

const waitFor = async (predicate: () => boolean) => {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  throw new Error("condition never became true");
};

// Teardown is driven by socket "close" events, so a test that ends the moment its assertion passes
// can leak a release into the next test's counters.
const drainChannels = (count: number) => waitFor(() => tracker.channelClosed.mock.calls.length === count);

describe("GatewayTunnelClient.openProxy", () => {
  beforeEach(() => {
    tracker.channelOpened.mockClear();
    tracker.channelClosed.mockClear();
    tracker.markSuspect.mockClear();
  });

  describe("against an unreachable gateway", () => {
    // Nothing is listening here, so any dial fails.
    const args = {
      gatewayId: GATEWAY_ID,
      protocol: GatewayProxyProtocol.Tcp,
      relayHost: "127.0.0.1:1",
      gateway: { clientCertificate: "c", clientPrivateKey: "k", serverCertificateChain: "chain" },
      relay: { clientCertificate: "c", clientPrivateKey: "k", serverCertificateChain: "chain" }
    };

    test("resolves when not eager, because the dial is deferred to the first client", async () => {
      const server = await setupGatewayProxy(args);
      expect(server.port).toBeGreaterThan(0);
      expect(server.hasEstablishedChannel()).toBe(false);
      await server.cleanup();
    });

    test("rejects when eager, which is what gives pool failover something to catch", async () => {
      await expect(setupGatewayProxy({ ...args, eager: true })).rejects.toThrow();
    });

    test("reports the failure as a transport error, so it is safe to retry elsewhere", async () => {
      await expect(setupGatewayProxy({ ...args, eager: true })).rejects.toMatchObject({
        name: "BadRequest",
        gatewayId: GATEWAY_ID
      });
    });

    test("counts no channel for a tunnel that never opened", async () => {
      await expect(setupGatewayProxy({ ...args, eager: true })).rejects.toThrow();
      expect(tracker.channelOpened).not.toHaveBeenCalled();
      expect(tracker.markSuspect).toHaveBeenCalledWith(GATEWAY_ID);
    });
  });

  describe("against a reachable gateway", () => {
    let relay: TFakeRelay;

    beforeEach(async () => {
      relay = await startFakeRelay();
    });

    afterEach(async () => {
      await relay.close();
    });

    test("does not touch the gateway until a client connects when not eager", async () => {
      const server = await setupGatewayProxy(argsFor(relay.relayHost));
      expect(relay.tunnelsOpened()).toBe(0);
      expect(server.hasEstablishedChannel()).toBe(false);
      await server.cleanup();
    });

    test("opens the tunnel during setup when eager", async () => {
      const server = await setupGatewayProxy({ ...argsFor(relay.relayHost), eager: true, longLived: true });
      await waitFor(() => relay.tunnelsOpened() === 1);
      expect(server.hasEstablishedChannel()).toBe(true);
      expect(tracker.channelOpened).toHaveBeenCalledTimes(1);

      await server.cleanup();
      await drainChannels(1);
    });

    test("hands the tunnel it already opened to the first client instead of dialing again", async () => {
      const server = await setupGatewayProxy({ ...argsFor(relay.relayHost), eager: true, longLived: true });
      await waitFor(() => relay.tunnelsOpened() === 1);

      // The reused tunnel has to still carry traffic; a probe-and-drop would fail here.
      await expect(connectAndEcho(server.port)).resolves.toBe("ping");
      expect(relay.tunnelsOpened()).toBe(1);
      expect(tracker.channelOpened).toHaveBeenCalledTimes(1);

      await server.cleanup();
      await drainChannels(1);
    });

    test("dials a fresh tunnel for the second client", async () => {
      const server = await setupGatewayProxy({ ...argsFor(relay.relayHost), eager: true, longLived: true });

      await expect(connectAndEcho(server.port)).resolves.toBe("ping");
      await expect(connectAndEcho(server.port)).resolves.toBe("ping");

      await waitFor(() => relay.tunnelsOpened() === 2);
      expect(tracker.channelOpened).toHaveBeenCalledTimes(2);

      await server.cleanup();
      await drainChannels(2);
    });

    test("releases the tunnel and its channel count when no client ever claims it", async () => {
      const server = await setupGatewayProxy({ ...argsFor(relay.relayHost), eager: true, longLived: true });
      await waitFor(() => relay.tunnelsOpened() === 1);

      await server.cleanup();

      await waitFor(() => relay.tunnelsClosed() === 1);
      await drainChannels(1);
    });

    test("releases the channel count once when a claimed tunnel closes", async () => {
      const server = await setupGatewayProxy({ ...argsFor(relay.relayHost), eager: true, longLived: true });
      await expect(connectAndEcho(server.port)).resolves.toBe("ping");
      await server.cleanup();

      await drainChannels(1);
    });
  });

  describe("verifying which gateway answered", () => {
    let relay: TFakeRelay | undefined;

    afterEach(async () => {
      await relay?.close();
      relay = undefined;
    });

    test("accepts the gateway its certificate names", async () => {
      relay = await startFakeRelay({ gatewayIdentity: GATEWAY_ID });
      const server = await setupGatewayProxy({ ...argsFor(relay.relayHost), eager: true, longLived: true });
      await expect(connectAndEcho(server.port)).resolves.toBe("ping");

      await server.cleanup();
      await drainChannels(1);
    });

    test("rejects a gateway whose certificate names a different gateway", async () => {
      relay = await startFakeRelay({ gatewayIdentity: "22222222-2222-2222-2222-222222222222" });
      await expect(setupGatewayProxy({ ...argsFor(relay.relayHost), eager: true })).rejects.toThrow(
        `The connection reached a gateway other than '${GATEWAY_ID}'`
      );
      expect(tracker.channelOpened).not.toHaveBeenCalled();
    });

    test("still accepts a certificate issued before gateway identities existed", async () => {
      relay = await startFakeRelay();
      const server = await setupGatewayProxy({ ...argsFor(relay.relayHost), eager: true, longLived: true });
      await expect(connectAndEcho(server.port)).resolves.toBe("ping");

      await server.cleanup();
      await drainChannels(1);
    });
  });

  describe("with a certificate from the production issuer", () => {
    let relay: TFakeRelay;
    let productionCaPem: string;

    beforeAll(async () => {
      const alg = keyAlgorithmToAlgCfg(CertKeyAlgorithm.RSA_2048);
      const caKeys = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
      const caCertificate = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: "01",
        name: "CN=Gateway Server CA",
        notBefore: new Date(Date.now() - 60_000),
        notAfter: new Date(Date.now() + 3_600_000),
        keys: caKeys,
        signingAlgorithm: alg,
        extensions: [new x509.BasicConstraintsExtension(true, undefined, true)]
      });
      productionCaPem = caCertificate.toString("pem");

      const { certificate, privateKey } = await issueGatewayServerCertificate({
        orgId: "org",
        gateway: { id: GATEWAY_ID },
        caCertificate,
        caPrivateKey: caKeys.privateKey
      });
      relay = await startFakeRelay({
        gatewayCertificate: {
          cert: certificate.toString("pem"),
          key: privateKey.export({ format: "pem", type: "pkcs8" }).toString()
        }
      });
    });

    afterAll(async () => {
      await relay.close();
    });

    beforeEach(() => {
      config.isDevelopmentMode = false;
    });

    afterEach(() => {
      config.isDevelopmentMode = true;
    });

    const argsExpecting = (gatewayId: string) => {
      const args = argsFor(relay.relayHost);
      return { ...args, gatewayId, gateway: { ...args.gateway, serverCertificateChain: productionCaPem } };
    };

    test("accepts the gateway it was issued to", async () => {
      const server = await setupGatewayProxy({ ...argsExpecting(GATEWAY_ID), eager: true, longLived: true });
      await expect(connectAndEcho(server.port)).resolves.toBe("ping");

      await server.cleanup();
      await drainChannels(1);
    });

    test("rejects it when a different gateway was expected", async () => {
      const otherGatewayId = "22222222-2222-2222-2222-222222222222";
      await expect(setupGatewayProxy({ ...argsExpecting(otherGatewayId), eager: true })).rejects.toThrow(
        `The connection reached a gateway other than '${otherGatewayId}'`
      );
    });
  });
});
