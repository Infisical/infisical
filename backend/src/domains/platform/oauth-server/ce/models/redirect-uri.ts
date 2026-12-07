const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

// A URI an authorization code is sent back to.
export class RedirectUri {
  private constructor(private readonly url: URL) {}

  static parse(uri: string): RedirectUri | null {
    try {
      return new RedirectUri(new URL(uri));
    } catch {
      return null;
    }
  }

  // https may name any host. Plaintext http is only allowed for loopback addresses (local development), per RFC 8252
  // and the OAuth 2.0 security BCP: http to an arbitrary host would expose authorization codes and tokens to network
  // interception.
  get isPermitted(): boolean {
    return this.url.protocol === "https:" || this.isLoopbackHttp;
  }

  // Whether `candidate` is one of the registered URIs. RFC 8252 section 7.3: a native app listens on whichever
  // loopback port is free when it starts the flow, so a loopback URI matches on any port.
  static isRegisteredIn(registeredUris: string[], candidate: string): boolean {
    const requested = RedirectUri.parse(candidate);
    return registeredUris.some((uri) => {
      if (uri === candidate) return true;
      const registered = RedirectUri.parse(uri);
      return registered !== null && requested !== null && registered.comparable === requested.comparable;
    });
  }

  private get isLoopbackHttp(): boolean {
    // IPv6 literals come with brackets.
    return this.url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(this.url.hostname.replace(/^\[|\]$/g, ""));
  }

  private get comparable(): string {
    const url = new URL(this.url.href);
    if (this.isLoopbackHttp) url.port = "";
    return url.toString();
  }
}
