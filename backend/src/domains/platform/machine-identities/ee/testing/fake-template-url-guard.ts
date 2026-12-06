import { RuleViolationError } from "@app/domains/lib/errors";

import { TTemplateUrlGuard } from "../services/dependencies";

const isPrivateHost = (hostname: string) =>
  hostname === "localhost" || /^(10|127)\./.test(hostname) || /^192\.168\./.test(hostname);

// The URL validator's own refusal, which the guard passes through: the HTTP layer's 400, told apart by name.
const localAddressRefusal = () => Object.assign(new Error("Local IPs not allowed as URL"), { name: "BadRequest" });

// Refuses localhost, 10.*, 127.* and 192.168.* the way the URL validator does, and treats the hosts in
// unresolvableHosts (and a URL that does not parse) as lookups that fail. Every check is recorded in `checks`.
export class FakeTemplateUrlGuard implements TTemplateUrlGuard {
  readonly checks: { method: "assertAllowed" | "assertResolvable"; url: string; fieldLabel?: string }[] = [];

  readonly unresolvableHosts = new Set<string>();

  async assertAllowed(url: string): Promise<void> {
    this.checks.push({ method: "assertAllowed", url });
    if (isPrivateHost(new URL(url).hostname)) throw localAddressRefusal();
  }

  async assertResolvable(url: string, fieldLabel: string): Promise<void> {
    this.checks.push({ method: "assertResolvable", url, fieldLabel });
    let hostname: string;
    try {
      ({ hostname } = new URL(url));
    } catch {
      hostname = "";
    }
    if (!hostname || this.unresolvableHosts.has(hostname)) {
      throw new RuleViolationError({
        message: `Could not resolve the host of the ${fieldLabel} '${url}'. Check the URL and that the host resolves from Infisical.`
      });
    }
    if (isPrivateHost(hostname)) throw localAddressRefusal();
  }
}
