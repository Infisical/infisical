import { RuleViolationError } from "@app/domains/lib/errors";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipServer } from "./kmip-server";

describe("KmipServer.certificateConfig", () => {
  test("should use the server's own settings and its name as the common name", () => {
    // Setup
    const kmipServer = KmipServer.create({
      orgId: "org-id",
      name: "primary",
      hostnamesOrIps: "kmip.example.com",
      ttl: "30d",
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256
    });

    // Action
    const config = kmipServer.certificateConfig();

    // Assert
    expect(config).toEqual({
      hostnamesOrIps: "kmip.example.com",
      ttl: "30d",
      commonName: "primary",
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256
    });
  });

  test("should default the TTL to a year and leave the algorithm to the CA", () => {
    // Setup
    const kmipServer = KmipServer.create({ orgId: "org-id", name: "primary", hostnamesOrIps: "localhost" });

    // Action
    const config = kmipServer.certificateConfig();

    // Assert
    expect(config).toEqual({
      hostnamesOrIps: "localhost",
      ttl: "1y",
      commonName: "primary",
      keyAlgorithm: undefined
    });
  });

  test.each(["", null])("should refuse a server whose hostnames are %j", (hostnamesOrIps) => {
    // Setup
    const row = KmipServer.create({ orgId: "org-id", name: "primary", hostnamesOrIps: "" }).toJSON();
    const kmipServer = KmipServer.restore({ ...row, hostnamesOrIps });

    // Assert
    expect(() => kmipServer.certificateConfig()).toThrow(
      new RuleViolationError({
        message: "KMIP server has no hostnames or IPs configured. Set them before connecting."
      })
    );
  });
});
