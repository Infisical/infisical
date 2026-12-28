import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";
import { beforeAll, describe, expect, it } from "vitest";

import { KubernetesConnectionMethod } from "../../models/providers/kubernetes/kubernetes-connection-enums";
import { KubernetesServiceAccountTokenCredentialsSchema } from "../../models/providers/kubernetes/kubernetes-connection-schemas";
import {
  CreateKubernetesConnectionSchema,
  SanitizedKubernetesConnectionSchema,
  UpdateKubernetesConnectionSchema
} from "./kubernetes-connection-schemas";

const GATEWAY_ID = "4b6f2c1e-8a5d-4c3b-9e7f-1a2b3c4d5e6f";
let CA_CERTIFICATE = "";

beforeAll(async () => {
  x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    name: "CN=Cluster CA",
    keys: keys as CryptoKeyPair,
    signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
    notBefore: new Date(),
    notAfter: new Date(Date.now() + 86_400_000)
  });
  CA_CERTIFICATE = cert.toString("pem");
});

const parseCredentials = (overrides: Record<string, unknown>) =>
  KubernetesServiceAccountTokenCredentialsSchema.safeParse({
    url: "https://k8s.example.com:6443",
    token: "service-account-token",
    ...overrides
  });

describe("KubernetesServiceAccountTokenCredentialsSchema", () => {
  it("verifies TLS unless told otherwise", () => {
    const parsed = parseCredentials({});
    expect(parsed.success && parsed.data.sslRejectUnauthorized).toBe(true);
  });

  it("accepts a cluster URL with a name, an IPv4 or an IPv6 address", () => {
    expect(parseCredentials({ url: "https://k8s.example.com" }).success).toBe(true);
    expect(parseCredentials({ url: "https://10.0.0.5:6443/" }).success).toBe(true);
    expect(parseCredentials({ url: "https://[fd00::1]:6443" }).success).toBe(true);
  });

  it.each([
    ["http://k8s.example.com:6443", /must start with https/],
    ["k8s.example.com:6443", /must start with https/],
    ["not a url", /must be a valid URL/],
    ["https://admin:hunter2@k8s.example.com", /username or password/],
    ["https://rancher.example.com/k8s/clusters/c-abc", /cannot contain a path/],
    ["https://k8s.example.com/?timeout=5", /cannot contain a path/]
  ])("rejects %s", (url, message) => {
    const parsed = parseCredentials({ url });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0].message).toMatch(message);
  });

  it("refuses a CA certificate bundle that holds anything but certificates", () => {
    // Built from parts so the test file holds no text a secret scanner reads as a key.
    const block = (label: string) => [`-----BEGIN ${label}-----`, "MIIE", `-----END ${label}-----`].join("\n");
    const keyLabel = ["PRIVATE", "KEY"].join(" ");
    expect(parseCredentials({ sslCertificate: `${CA_CERTIFICATE}\n${block(keyLabel)}` }).success).toBe(false);
    expect(parseCredentials({ sslCertificate: `${block(`EC ${keyLabel}`)}\n${CA_CERTIFICATE}` }).success).toBe(false);
    expect(parseCredentials({ sslCertificate: `${CA_CERTIFICATE}\n${CA_CERTIFICATE}` }).success).toBe(true);
  });

  it("treats an empty CA certificate as none", () => {
    ["", "  \n "].forEach((sslCertificate) => {
      const parsed = parseCredentials({ sslCertificate });
      expect(parsed.success).toBe(true);
      expect(parsed.data?.sslCertificate).toBeUndefined();
    });
  });

  it("requires a token and a CA certificate that parses", () => {
    expect(parseCredentials({ token: "   " }).success).toBe(false);
    expect(parseCredentials({ sslCertificate: CA_CERTIFICATE }).success).toBe(true);
    expect(parseCredentials({ sslCertificate: "MIIB" }).error?.issues[0].message).toMatch(/only PEM certificates/);
    const unreadable = ["-----BEGIN CERTIFICATE-----", "MIIB", "-----END CERTIFICATE-----"].join("\n");
    expect(parseCredentials({ sslCertificate: unreadable }).success).toBe(false);
  });
});

describe("CreateKubernetesConnectionSchema", () => {
  const gatewayServiceAccount = { name: "prod-cluster", method: KubernetesConnectionMethod.GatewayServiceAccount };

  it("needs a gateway or a gateway pool for the Gateway Service Account method", () => {
    const withoutGateway = CreateKubernetesConnectionSchema.safeParse({ ...gatewayServiceAccount, credentials: {} });
    expect(withoutGateway.success).toBe(false);
    expect(withoutGateway.error?.issues[0].path).toEqual(["gatewayId"]);

    expect(
      CreateKubernetesConnectionSchema.safeParse({ ...gatewayServiceAccount, credentials: {}, gatewayId: GATEWAY_ID })
        .success
    ).toBe(true);
    expect(
      CreateKubernetesConnectionSchema.safeParse({
        ...gatewayServiceAccount,
        credentials: {},
        gatewayPoolId: GATEWAY_ID
      }).success
    ).toBe(true);
  });

  it("stores nothing a caller sends as Gateway Service Account credentials", () => {
    const parsed = CreateKubernetesConnectionSchema.parse({
      ...gatewayServiceAccount,
      credentials: { token: "ignored" },
      gatewayId: GATEWAY_ID
    });
    expect(parsed.credentials).toEqual({});
  });

  it("needs a gateway or a gateway pool for the Service Account Token method too", () => {
    const tokenConnection = {
      name: "prod-cluster",
      method: KubernetesConnectionMethod.ServiceAccountToken,
      credentials: { url: "https://k8s.example.com:6443", token: "service-account-token" }
    };
    const withoutGateway = CreateKubernetesConnectionSchema.safeParse(tokenConnection);
    expect(withoutGateway.success).toBe(false);
    expect(withoutGateway.error?.issues[0].path).toEqual(["gatewayId"]);
    expect(withoutGateway.error?.issues[0].message).toMatch(/reaches its cluster through a gateway/);

    expect(CreateKubernetesConnectionSchema.safeParse({ ...tokenConnection, gatewayId: GATEWAY_ID }).success).toBe(
      true
    );
    expect(CreateKubernetesConnectionSchema.safeParse({ ...tokenConnection, gatewayPoolId: GATEWAY_ID }).success).toBe(
      true
    );
  });

  it("refuses platform managed credentials and rotation", () => {
    const base = { ...gatewayServiceAccount, credentials: {}, gatewayId: GATEWAY_ID };
    expect(CreateKubernetesConnectionSchema.safeParse({ ...base, isPlatformManagedCredentials: true }).success).toBe(
      false
    );
    expect(CreateKubernetesConnectionSchema.safeParse({ ...base, isAutoRotationEnabled: true }).success).toBe(false);
  });
});

describe("UpdateKubernetesConnectionSchema", () => {
  it("accepts a gateway change on its own, new token credentials, or empty credentials", () => {
    expect(UpdateKubernetesConnectionSchema.safeParse({ gatewayId: GATEWAY_ID }).success).toBe(true);
    expect(
      UpdateKubernetesConnectionSchema.safeParse({
        credentials: { url: "https://k8s.example.com:6443", token: "new-token" }
      }).success
    ).toBe(true);
    expect(UpdateKubernetesConnectionSchema.safeParse({ credentials: {} }).success).toBe(true);
  });

  it("rejects credentials that are neither complete nor empty", () => {
    expect(
      UpdateKubernetesConnectionSchema.safeParse({ credentials: { url: "https://k8s.example.com" } }).success
    ).toBe(false);
  });
});

describe("SanitizedKubernetesConnectionSchema", () => {
  it("never returns the service account token", () => {
    const [, tokenConnection] = SanitizedKubernetesConnectionSchema.options;
    expect(Object.keys(tokenConnection.shape.credentials.shape)).toEqual([
      "url",
      "sslRejectUnauthorized",
      "sslCertificate"
    ]);
  });
});
