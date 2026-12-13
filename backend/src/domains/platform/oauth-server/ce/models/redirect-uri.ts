const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

export class RedirectUri {
  private constructor(private readonly url: URL) {}

  static parse(uri: string): RedirectUri | null {
    try {
      return new RedirectUri(new URL(uri));
    } catch {
      return null;
    }
  }

  // Plain http only for loopback (RFC 8252 and the OAuth security BCP): elsewhere it'd expose codes and tokens to
  // network interception.
  get isPermitted(): boolean {
    return this.url.protocol === "https:" || this.isLoopbackHttp;
  }

  // RFC 8252 section 7.3: a native app listens on whichever loopback port is free, so a loopback URI matches any port.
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
