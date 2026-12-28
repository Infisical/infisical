import net from "node:net";

import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";

const DNS_LABEL_REGEX = new RE2(/^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/);
const TRAILING_DOT_REGEX = new RE2(/\.$/);

// A gateway's host:port for direct connections. It lands in copy-and-run deploy commands, so a host carrying shell
// syntax must not pass.
export class DirectAddress {
  private constructor(
    private readonly hostValue: string,
    private readonly portValue: number
  ) {}

  static create(address: string): DirectAddress {
    // Never echo the address: it can arrive shaped like a connection string.
    const invalidFormat = () =>
      new RuleViolationError({
        message: "Gateway direct address must use the host:port format, such as gateway.internal:8443"
      });

    let parsed: URL;
    try {
      parsed = new URL(`tcp://${address}`);
    } catch {
      throw invalidFormat();
    }

    if (
      !parsed.hostname ||
      !parsed.port ||
      parsed.username ||
      parsed.password ||
      parsed.pathname ||
      parsed.search ||
      parsed.hash
    ) {
      throw invalidFormat();
    }

    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RuleViolationError({ message: "Gateway direct address must include a port from 1 to 65535" });
    }

    const host = parsed.hostname.startsWith("[") ? parsed.hostname.slice(1, -1) : parsed.hostname;
    if (!DirectAddress.isValidHost(host)) {
      throw new RuleViolationError({
        message: "Gateway direct address host must be an IP address or a DNS hostname"
      });
    }

    return new DirectAddress(host, port);
  }

  get host(): string {
    return this.hostValue;
  }

  get port(): number {
    return this.portValue;
  }

  private static isValidHost(host: string): boolean {
    if (net.isIP(host)) return true;
    if (host.length > 253) return false;
    const labels = host.replace(TRAILING_DOT_REGEX, "").split(".");
    return labels.length > 0 && labels.every((label) => DNS_LABEL_REGEX.test(label));
  }
}
