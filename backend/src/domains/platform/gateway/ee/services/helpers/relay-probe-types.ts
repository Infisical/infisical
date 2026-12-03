export type TRelayProbeInput = {
  relayHost: string;
  clientCertificate: string;
  clientPrivateKey: string;
  serverCertificateChain: string;
  timeoutMs: number;
};

// Opens an mTLS connection to a relay with short-lived client credentials. Throws when the relay is not reachable.
export type TRelayProbeClient = {
  probe(input: TRelayProbeInput): Promise<void>;
};
