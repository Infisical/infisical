// Ports to outside systems that more than one auth method shares.

export type TOutboundUrlGuard = {
  // Refuses a URL that resolves to a local or private address, unless the instance allows those. The refusal is the
  // URL validator's own 400, unchanged, as legacy let it through.
  assertAllowed(url: string): Promise<void>;
};

export type TJwksKeySet = {
  // The PEM public key of the signing key with this kid. jwks-rsa's errors pass through unchanged: callers tell a
  // SigningKeyNotFoundError by its name, and OIDC echoes the message of any other.
  getSigningKey(kid: string | undefined): Promise<string>;
  // The PEM public keys of every signing key the endpoint lists.
  getSigningKeys(): Promise<string[]>;
};

export type TJwksClient = {
  // Pins the JWKS URL to a public address before anything is fetched; a refused URL is the validator's 400.
  open(input: { jwksUri: string; caCert?: string }): Promise<TJwksKeySet>;
};
