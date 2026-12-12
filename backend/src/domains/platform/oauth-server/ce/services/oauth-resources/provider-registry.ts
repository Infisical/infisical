import { OauthProductResource } from "@app/lib/auth/oauth";

import { TOauthResourceProvider, TOauthResourceProviderRegistry } from "../dependencies";

export class OauthResourceProviderRegistry implements TOauthResourceProviderRegistry {
  private readonly providers = new Map<OauthProductResource, TOauthResourceProvider>();

  register(kind: OauthProductResource, provider: TOauthResourceProvider): void {
    if (this.providers.has(kind)) throw new Error(`An OAuth resource provider for '${kind}' is already registered`);
    this.providers.set(kind, provider);
  }

  find(kind: OauthProductResource): TOauthResourceProvider | undefined {
    return this.providers.get(kind);
  }
}
