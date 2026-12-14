import { describe, expect, test } from "vitest";

import { classifyProbeFailure, describeProbeFailures, GatewayFailureKind, GatewayProbeHop } from "./gateway-health";

describe("classifyProbeFailure", () => {
  test.each([
    [
      "relay",
      "TLS connection error: connect ECONNREFUSED 10.0.0.9:8443",
      GatewayProbeHop.InfisicalToRelay,
      GatewayFailureKind.TcpRefused
    ],
    ["relay", "TLS connection timeout", GatewayProbeHop.InfisicalToRelay, GatewayFailureKind.TcpTimeout],
    [
      "relay",
      "TLS connection error: getaddrinfo ENOTFOUND relay.example.com",
      GatewayProbeHop.InfisicalToRelay,
      GatewayFailureKind.Dns
    ],
    [
      "relay",
      "TLS connection error: self-signed certificate in certificate chain",
      GatewayProbeHop.InfisicalToRelay,
      GatewayFailureKind.TlsUntrusted
    ],
    [
      "relay",
      "Failed to establish gateway mTLS: Client network socket disconnected before secure TLS connection was established",
      GatewayProbeHop.RelayToGateway,
      GatewayFailureKind.NotConnectedToRelay
    ],
    [
      "relay",
      "Gateway TLS authorization failed: unable to verify the first certificate",
      GatewayProbeHop.RelayToGateway,
      GatewayFailureKind.TlsUntrusted
    ],
    ["relay", "Gateway connection timeout", GatewayProbeHop.RelayToGateway, GatewayFailureKind.GatewayUnresponsive],
    [
      "direct",
      "Failed to establish gateway mTLS: connect ECONNREFUSED 10.0.0.5:16615",
      GatewayProbeHop.InfisicalToGateway,
      GatewayFailureKind.TcpRefused
    ],
    ["direct", "Gateway connection timeout", GatewayProbeHop.InfisicalToGateway, GatewayFailureKind.TcpTimeout],
    [
      "relay",
      "Failed to establish gateway mTLS: certificate has expired",
      GatewayProbeHop.RelayToGateway,
      GatewayFailureKind.CertExpired
    ],
    [
      "relay",
      "Failed to establish gateway mTLS: self-signed certificate",
      GatewayProbeHop.RelayToGateway,
      GatewayFailureKind.TlsUntrusted
    ],
    ["relay", "getaddrinfo ENOTFOUND relay.example.com", GatewayProbeHop.InfisicalToRelay, GatewayFailureKind.Dns],
    [
      "relay",
      "Gateway has no reachable transport",
      GatewayProbeHop.InfisicalToRelay,
      GatewayFailureKind.NoRelayAssigned
    ],
    ["direct", "TCP connection timeout", GatewayProbeHop.InfisicalToGateway, GatewayFailureKind.TcpTimeout],
    [
      "direct",
      "Connection closed without receiving response",
      GatewayProbeHop.InfisicalToGateway,
      GatewayFailureKind.GatewayUnresponsive
    ]
  ] as const)("%s: %s", (transport, message, hop, kind) => {
    expect(classifyProbeFailure(transport, message)).toEqual({ hop, kind });
  });

  test("a relay probe that times out before either leg reports has no hop", () => {
    expect(classifyProbeFailure("relay", "TCP connection timeout")).toEqual({ kind: GatewayFailureKind.TcpTimeout });
  });
});

describe("describeProbeFailures", () => {
  test("names the hop and reason, the raw message when the reason is unknown, and hopless timeouts", () => {
    expect(
      describeProbeFailures({
        transports: [
          {
            transport: "relay",
            ok: false,
            at: "",
            hop: GatewayProbeHop.InfisicalToRelay,
            kind: GatewayFailureKind.TcpRefused
          },
          {
            transport: "direct",
            ok: false,
            at: "",
            hop: GatewayProbeHop.InfisicalToGateway,
            kind: GatewayFailureKind.Unknown,
            message: "boom"
          }
        ]
      })
    ).toBe(
      "Health check failed: Infisical could not reach the relay (the connection was refused); Infisical could not reach the gateway directly: boom."
    );
    expect(
      describeProbeFailures({
        transports: [{ transport: "relay", ok: false, at: "", kind: GatewayFailureKind.TcpTimeout }]
      })
    ).toBe("Health check failed: the health check over the relay got no answer in time.");
  });
});
