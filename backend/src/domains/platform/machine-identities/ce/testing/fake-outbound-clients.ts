/* eslint-disable max-classes-per-file */
import {
  TJwksClient,
  TJwksKeySet,
  TOidcDiscoveryClient,
  TOutboundUrlGuard,
  TSpiffeBundleClient
} from "../services/dependencies";

// Serves the bundle a test set for every endpoint, or throws the error it set.
export class FakeSpiffeBundleClient implements TSpiffeBundleClient {
  readonly fetched: { endpointUrl: string; caCert?: string }[] = [];

  bundle = "";

  error?: Error;

  async fetchBundle(input: { endpointUrl: string; caCert?: string }): Promise<string> {
    this.fetched.push(input);
    if (this.error) throw this.error;
    return this.bundle;
  }
}

// Answers every discovery request with the document a test set, or throws the error it set.
export class FakeOidcDiscoveryClient implements TOidcDiscoveryClient {
  readonly requests: { discoveryUrl: string; caCert?: string }[] = [];

  constructor(
    public document: { jwks_uri?: string } = { jwks_uri: "https://issuer.example.com/jwks" },
    public error?: Error
  ) {}

  async fetchDiscoveryDocument(input: { discoveryUrl: string; caCert?: string }): Promise<{ jwks_uri?: string }> {
    this.requests.push(input);
    if (this.error) throw this.error;
    return this.document;
  }
}

// Allows every URL except those a test refuses, with the error it set.
export class FakeOutboundUrlGuard implements TOutboundUrlGuard {
  readonly checked: string[] = [];

  readonly refused = new Map<string, Error>();

  async assertAllowed(url: string): Promise<void> {
    this.checked.push(url);
    const error = this.refused.get(url);
    if (error) throw error;
  }
}

// Serves the PEM keys a test set, by kid. A kid it does not hold is jwks-rsa's SigningKeyNotFoundError.
export class FakeJwksClient implements TJwksClient {
  readonly opened: { jwksUri: string; caCert?: string }[] = [];

  readonly keys = new Map<string, string>();

  // Thrown by open, as the URL pin would.
  openError?: Error;

  // Thrown by every key lookup, as a failed fetch would.
  fetchError?: Error;

  async open(input: { jwksUri: string; caCert?: string }): Promise<TJwksKeySet> {
    this.opened.push(input);
    if (this.openError) throw this.openError;
    return {
      getSigningKey: async (kid) => {
        if (this.fetchError) throw this.fetchError;
        const key = kid ? this.keys.get(kid) : undefined;
        if (!key) {
          const error = new Error(`Unable to find a signing key that matches '${kid}'`);
          error.name = "SigningKeyNotFoundError";
          throw error;
        }
        return key;
      },
      getSigningKeys: async () => {
        if (this.fetchError) throw this.fetchError;
        return [...this.keys.values()];
      }
    };
  }
}
