import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { SsoProvider } from "@app/lib/types";

import { TSsoMethodDirectory } from "../services/dependencies";

// Tests set each org's active methods in priority order (SAML, OIDC, LDAP); the first one is the org's auth method.
export class FakeSsoMethodDirectory implements TSsoMethodDirectory {
  readonly activeMethods = new Map<string, { method: SsoProvider; lastUsed: Date | null }[]>();
  readonly replicaActiveMethods = new Map<string, { method: SsoProvider; lastUsed: Date | null }[]>();

  setMethod(orgId: string, method: SsoProvider): this {
    this.activeMethods.set(orgId, [{ method, lastUsed: null }]);
    return this;
  }

  async listActiveMethods(orgId: string, options?: TReadOptions) {
    const stale = options?.readFrom === ReadFrom.Primary ? undefined : this.replicaActiveMethods.get(orgId);
    return stale ?? this.activeMethods.get(orgId) ?? [];
  }

  async findOrgAuthMethods(orgIds: string[]): Promise<Map<string, SsoProvider>> {
    const methods = new Map<string, SsoProvider>();
    orgIds.forEach((orgId) => {
      const [first] = this.activeMethods.get(orgId) ?? [];
      if (first) methods.set(orgId, first.method);
    });
    return methods;
  }
}
