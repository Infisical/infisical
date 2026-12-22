import * as x509 from "@peculiar/x509";
import crypto from "crypto";
import dns from "dns";
import net from "net";
import { Netmask } from "netmask";
import RE2 from "re2";
import tls from "tls";

import { TPkiDiscoveryConfigs } from "@app/db/schemas";
import { getConfig } from "@app/lib/config/env";
import { asNonSharedBuffer } from "@app/lib/fn";
import { isPrivateIp } from "@app/lib/ip/ipRange";
import { logger } from "@app/lib/logger";
import { extractCertificateAlgorithms } from "@app/services/certificate/certificate-fns";
import {
  CertExtendedKeyUsage,
  CertExtendedKeyUsageOIDToName,
  CertKeyUsage
} from "@app/services/certificate/certificate-types";

import {
  PkiInstallationLocationType,
  ScanEndpointFailureReason,
  TNetworkTargetConfig,
  TPkiInstallationLocationDetails,
  TScanCertificateResult,
  TScanEndpointResult,
  TScanTarget
} from "./pki-discovery-types";

export const listItems = (items: string[], max: number) =>
  items.length > max ? `${items.slice(0, max).join(", ")} and ${items.length - max} more` : items.join(", ");

const PUBLIC_DNS_RESOLVERS = [
  { name: "Google", servers: ["8.8.8.8", "8.8.4.4"] },
  { name: "Cloudflare", servers: ["1.1.1.1", "1.0.0.1"] },
  { name: "Quad9", servers: ["9.9.9.9", "149.112.112.112"] },
  { name: "OpenDNS", servers: ["208.67.222.222", "208.67.220.220"] }
];

const DNS_RESOLUTION_TIMEOUT = 5000;

export const DEFAULT_TLS_PORTS = "443, 8443, 636, 993, 995";
export const MAX_PORTS = 5;
export const MAX_IPS = 256;
export const MAX_DOMAINS = 20;
export const MIN_CIDR_PREFIX = 24;

const TLS_SCAN_TIMEOUT = 3000;

const shouldBlockPrivateIps = (hasGateway: boolean): boolean => {
  if (hasGateway) return false;
  const appCfg = getConfig();
  if (appCfg.isDevelopmentMode || appCfg.ALLOW_INTERNAL_IP_CONNECTIONS) return false;
  return true;
};

export const getPrivateIpRangeError = (ipRanges: string[] | undefined, hasGateway: boolean): string | undefined => {
  if (!ipRanges?.length || !shouldBlockPrivateIps(hasGateway)) return undefined;

  const appCfg = getConfig();
  const selfHostedHint = appCfg.isCloud
    ? ""
    : " If you are self-hosting, you can alternatively set the 'ALLOW_INTERNAL_IP_CONNECTIONS' environment variable to 'true' on your instance to scan private networks without a gateway.";

  if (ipRanges.some((ip) => !ip.includes("/") && isPrivateIp(ip))) {
    return `Private/internal IP addresses require a gateway. Use a gateway to scan private networks.${selfHostedHint}`;
  }
  if (ipRanges.some((cidr) => cidr.includes("/") && isPrivateIp(cidr.split("/")[0]))) {
    return `Private/internal CIDR ranges require a gateway. Use a gateway to scan private networks.${selfHostedHint}`;
  }
  return undefined;
};

export type TTargetValidationResult = {
  valid: boolean;
  error?: string;
  ipCount?: number;
  portCount?: number;
};

export const validateTargetConfig = (
  ipRanges: string[] | undefined,
  ports: string | undefined,
  domains?: string[],
  hasGateway?: boolean
): TTargetValidationResult => {
  if (!ports || !ports.trim()) {
    return { valid: false, error: "Ports are required" };
  }

  // eslint-disable-next-line @typescript-eslint/no-use-before-define
  const parsedPorts = parsePorts(ports, MAX_PORTS + 1); // Parse one extra to detect overflow
  if (parsedPorts.length === 0) {
    return { valid: false, error: "No valid ports specified" };
  }
  if (parsedPorts.length > MAX_PORTS) {
    return { valid: false, error: `Maximum ${MAX_PORTS} ports allowed` };
  }

  const hasIpRanges = ipRanges && ipRanges.length > 0;
  const hasDomains = domains && domains.length > 0;

  if (!hasIpRanges && !hasDomains) {
    return { valid: false, error: "At least one IP range or domain is required" };
  }

  if (hasDomains) {
    const wildcardDomains = domains.filter((d) => d.startsWith("*.") || d.startsWith("*"));
    if (wildcardDomains.length > 0) {
      return { valid: false, error: "Wildcard domains are not supported. Please enter specific domain names." };
    }

    if (domains.length > MAX_DOMAINS) {
      return { valid: false, error: `Maximum ${MAX_DOMAINS} domains allowed per discovery` };
    }
  }

  if (!hasIpRanges && hasDomains) {
    return { valid: true, ipCount: 0, portCount: parsedPorts.length };
  }

  if (hasIpRanges) {
    const invalidRange = ipRanges.find((r) => net.isIP(r.split("/")[0]) === 0);
    if (invalidRange) {
      return {
        valid: false,
        error: `'${invalidRange}' is not a valid IP address or CIDR range. Add hostnames as domains instead.`
      };
    }

    const cidrRanges = ipRanges.filter((r) => r.includes("/"));
    const singleIps = ipRanges.filter((r) => !r.includes("/"));

    const privateIpRangeError = getPrivateIpRangeError(ipRanges, !!hasGateway);
    if (privateIpRangeError) {
      return { valid: false, error: privateIpRangeError };
    }

    let totalIpCount = singleIps.length;

    for (const cidr of cidrRanges) {
      const prefixMatch = cidr.match(new RE2("\\/([0-9]+)$"));
      if (!prefixMatch) {
        return { valid: false, error: `Invalid CIDR notation: ${cidr}` };
      }
      if (!net.isIPv4(cidr.split("/")[0])) {
        return {
          valid: false,
          error: `IPv6 CIDR ranges are not supported: '${cidr}'. Enter individual IPv6 addresses instead.`
        };
      }
      const prefix = parseInt(prefixMatch[1], 10);
      if (prefix > 32) {
        return { valid: false, error: `Invalid CIDR notation: ${cidr}` };
      }
      if (prefix < MIN_CIDR_PREFIX) {
        return {
          valid: false,
          error: `CIDR range too large. Maximum is /${MIN_CIDR_PREFIX} (256 IPs). Got /${prefix}`
        };
      }
      totalIpCount += 2 ** (32 - prefix);
    }

    if (totalIpCount > MAX_IPS) {
      return { valid: false, error: `Maximum ${MAX_IPS} total IPs allowed (including expanded CIDR ranges)` };
    }

    return { valid: true, ipCount: totalIpCount, portCount: parsedPorts.length };
  }

  return { valid: true, ipCount: 0, portCount: parsedPorts.length };
};

export const parsePorts = (portsStr: string | undefined, maxPorts = MAX_PORTS): number[] => {
  if (!portsStr || !portsStr.trim()) {
    return [];
  }

  const ports = new Set<number>();
  const parts = portsStr.split(",").map((p) => p.trim());

  for (const part of parts) {
    if (ports.size >= maxPorts) break;

    if (part.includes("-")) {
      const [startStr, endStr] = part.split("-").map((p) => p.trim());
      const start = parseInt(startStr, 10);
      const end = parseInt(endStr, 10);

      if (!Number.isNaN(start) && !Number.isNaN(end) && start >= 1 && end <= 65535 && start <= end) {
        for (let p = start; p <= end && ports.size < maxPorts; p += 1) {
          ports.add(p);
        }
      }
    } else {
      const port = parseInt(part, 10);
      if (!Number.isNaN(port) && port >= 1 && port <= 65535) {
        ports.add(port);
      }
    }
  }

  return Array.from(ports).sort((a, b) => a - b);
};

const isIpAddress = (host: string): boolean => {
  return net.isIP(host) !== 0;
};

export const scanEndpoint = async (
  host: string,
  port: number,
  timeout = TLS_SCAN_TIMEOUT,
  sniHostname?: string,
  sigalgs?: string
): Promise<TScanEndpointResult> => {
  return new Promise((resolve) => {
    const certificates: TScanCertificateResult[] = [];

    let servername: string | undefined;
    if (sniHostname) {
      if (!isIpAddress(sniHostname)) servername = sniHostname;
    } else if (!isIpAddress(host)) {
      servername = host;
    }
    const socket = tls.connect(
      {
        host,
        port,
        servername,
        rejectUnauthorized: false,
        timeout,
        minVersion: "TLSv1.2",
        ...(sigalgs && { sigalgs })
      },
      () => {
        try {
          const cert = socket.getPeerCertificate(true);
          if (cert && Object.keys(cert).length > 0) {
            let currentCert: tls.DetailedPeerCertificate | undefined = cert;
            const seenFingerprints = new Set<string>();
            const chainPems: string[] = [];
            let leafCertResult: TScanCertificateResult | null = null;

            while (currentCert && !seenFingerprints.has(currentCert.fingerprint256)) {
              seenFingerprints.add(currentCert.fingerprint256);

              // eslint-disable-next-line @typescript-eslint/no-use-before-define
              const certResult = parseCertificateDer(currentCert.raw);
              if (certResult) {
                if (certResult.pemChain.length > 0) {
                  chainPems.push(certResult.pemChain[0]);
                }
                if (!leafCertResult) {
                  leafCertResult = certResult;
                }
              }

              currentCert = currentCert.issuerCertificate;
              if (currentCert && currentCert.fingerprint256 === cert.fingerprint256) {
                break;
              }
            }

            if (leafCertResult) {
              leafCertResult.pemChain = chainPems;
              certificates.push(leafCertResult);
            }
          }

          socket.end();
          resolve({
            success: true,
            host,
            port,
            certificates
          });
        } catch (error) {
          socket.end();
          resolve({
            success: false,
            host,
            port,
            error: error instanceof Error ? error.message : "Failed to parse certificate",
            failureReason: ScanEndpointFailureReason.CertificateParseError
          });
        }
      }
    );

    // Connection-level failures are expected when scanning IP ranges.
    // Most endpoints won't have TLS — these are not real errors.
    socket.on("timeout", () => {
      socket.destroy();
      resolve({
        success: false,
        host,
        port,
        failureReason: ScanEndpointFailureReason.ConnectionFailed
      });
    });

    socket.on("error", () => {
      socket.destroy();
      resolve({
        success: false,
        host,
        port,
        failureReason: ScanEndpointFailureReason.ConnectionFailed
      });
    });
  });
};

const getNameField = (name: x509.Name, field: string) => name.getField(field).join(", ") || undefined;

// A malformed algorithm parameter must not drop the certificate, or a TLS scan records the issuer instead.
const readAlgorithms = (x509Cert: x509.X509Certificate): { keyAlgorithm?: string; signatureAlgorithm?: string } => {
  try {
    return extractCertificateAlgorithms(x509Cert);
  } catch (error) {
    logger.warn(error, "Failed to read discovered certificate algorithms");
    return {};
  }
};

export const parseCertificateDer = (derBuffer: Buffer): TScanCertificateResult | null => {
  try {
    const nodeCert = new crypto.X509Certificate(derBuffer);
    const x509Cert = new x509.X509Certificate(asNonSharedBuffer(derBuffer));
    const { keyAlgorithm, signatureAlgorithm } = readAlgorithms(x509Cert);

    const altNames = nodeCert.subjectAltName
      ?.split(", ")
      .map((entry) => {
        const colonIdx = entry.indexOf(":");
        return colonIdx >= 0 ? entry.substring(colonIdx + 1) : entry;
      })
      .filter(Boolean)
      .join(", ");

    let keyUsages: CertKeyUsage[] = [];
    const keyUsagesExt = x509Cert.getExtension("2.5.29.15") as x509.KeyUsagesExtension;
    if (keyUsagesExt) {
      keyUsages = Object.values(CertKeyUsage).filter(
        // eslint-disable-next-line no-bitwise
        (keyUsage) => (x509.KeyUsageFlags[keyUsage] & keyUsagesExt.usages) !== 0
      );
    }

    let extendedKeyUsages: CertExtendedKeyUsage[] = [];
    const extKeyUsageExt = x509Cert.getExtension("2.5.29.37") as x509.ExtendedKeyUsageExtension;
    if (extKeyUsageExt) {
      extendedKeyUsages = extKeyUsageExt.usages
        .map((ekuOid) => CertExtendedKeyUsageOIDToName[ekuOid as string])
        .filter(Boolean);
    }

    const basicConstraints = x509Cert.getExtension(x509.BasicConstraintsExtension);
    const subject = x509Cert.subjectName;
    const issuer = x509Cert.issuerName;

    return {
      pemChain: [x509Cert.toString("pem")],
      // eslint-disable-next-line @typescript-eslint/no-use-before-define
      fingerprint: computeCertFingerprint(derBuffer),
      // eslint-disable-next-line @typescript-eslint/no-use-before-define
      fingerprintSha1: computeCertFingerprintSha1(derBuffer),
      commonName: getNameField(subject, "CN") || "",
      altNames: altNames || undefined,
      notBefore: new Date(nodeCert.validFrom),
      notAfter: new Date(nodeCert.validTo),
      serialNumber: nodeCert.serialNumber,
      subjectOrganization: getNameField(subject, "O"),
      subjectOrganizationalUnit: getNameField(subject, "OU"),
      subjectCountry: getNameField(subject, "C"),
      subjectState: getNameField(subject, "ST"),
      subjectLocality: getNameField(subject, "L"),
      keyAlgorithm,
      signatureAlgorithm,
      keyUsages,
      extendedKeyUsages,
      isCA: basicConstraints ? basicConstraints.ca : nodeCert.ca,
      pathLength: basicConstraints?.pathLength,
      issuerCommonName: getNameField(issuer, "CN"),
      issuerOrganization: getNameField(issuer, "O")
    };
  } catch (error) {
    logger.error(error, "Failed to parse discovered certificate");
    return null;
  }
};

const formatFingerprint = (hash: string) =>
  new RE2(".{2}", "g").match(hash.toUpperCase())?.join(":") ?? hash.toUpperCase();

export const computeCertFingerprint = (derBuffer: Buffer): string => {
  return formatFingerprint(crypto.createHash("sha256").update(derBuffer).digest("hex"));
};

export const computeCertFingerprintSha1 = (derBuffer: Buffer): string => {
  return formatFingerprint(crypto.createHash("sha1").update(derBuffer).digest("hex"));
};

export const expandCIDR = (cidr: string): string[] => {
  try {
    const block = new Netmask(cidr);
    const ips: string[] = [];

    block.forEach((ip) => {
      ips.push(ip);
    });

    return ips;
  } catch {
    return [cidr];
  }
};

const resolveWithDnsServer = async (
  domain: string,
  dnsServers: string[],
  recordType: "A" | "AAAA" = "A"
): Promise<string[]> => {
  return new Promise((resolve) => {
    const resolver = new dns.Resolver();
    resolver.setServers(dnsServers);

    const timeout = setTimeout(() => {
      resolver.cancel();
      resolve([]);
    }, DNS_RESOLUTION_TIMEOUT);

    const callback = (err: NodeJS.ErrnoException | null, addresses: string[]) => {
      clearTimeout(timeout);
      if (err) {
        resolve([]);
        return;
      }
      resolve(addresses);
    };

    if (recordType === "AAAA") {
      resolver.resolve6(domain, callback);
    } else {
      resolver.resolve4(domain, callback);
    }
  });
};

const resolveSingleCname = (host: string, dnsServers: string[]): Promise<string | null> => {
  return new Promise((resolve) => {
    const resolver = new dns.Resolver();
    resolver.setServers(dnsServers);

    const timeout = setTimeout(() => {
      resolver.cancel();
      resolve(null);
    }, DNS_RESOLUTION_TIMEOUT);

    resolver.resolveCname(host, (err, addresses) => {
      clearTimeout(timeout);
      if (err || !addresses || addresses.length === 0) {
        resolve(null);
        return;
      }
      resolve(addresses[0]);
    });
  });
};

const resolveCnameChain = async (domain: string, dnsServers: string[]): Promise<string[]> => {
  const cnames: string[] = [];
  let current = domain;
  const maxDepth = 10;

  for (let depth = 0; depth < maxDepth; depth += 1) {
    // eslint-disable-next-line no-await-in-loop
    const target = await resolveSingleCname(current, dnsServers);

    if (!target) break;

    cnames.push(target);
    current = target;
  }

  return cnames;
};

export const resolveDomain = async (domain: string): Promise<string[]> => {
  const allIps = new Set<string>();

  const resolverPromises = PUBLIC_DNS_RESOLVERS.flatMap(({ servers }) => [
    resolveWithDnsServer(domain, servers, "A"),
    resolveWithDnsServer(domain, servers, "AAAA"),
    resolveCnameChain(domain, servers)
  ]);

  const results = await Promise.all(resolverPromises);

  const cnameTargets = new Set<string>();

  for (const result of results) {
    for (const value of result) {
      const isIp = net.isIP(value) !== 0;
      if (isIp) {
        allIps.add(value);
      } else {
        cnameTargets.add(value);
      }
    }
  }

  if (cnameTargets.size > 0) {
    const cnameResolutions = Array.from(cnameTargets).flatMap((target) =>
      PUBLIC_DNS_RESOLVERS.flatMap(({ servers }) => [
        resolveWithDnsServer(target, servers, "A"),
        resolveWithDnsServer(target, servers, "AAAA")
      ])
    );

    const cnameResults = await Promise.all(cnameResolutions);
    for (const ips of cnameResults) {
      for (const ip of ips) {
        allIps.add(ip);
      }
    }
  }

  const uniqueIps = Array.from(allIps);

  if (uniqueIps.length === 0) {
    logger.warn({ domain }, "Domain could not be resolved by any DNS resolver");
  }

  return uniqueIps;
};

export const resolveTargets = async (
  targetConfig: TNetworkTargetConfig,
  hasGateway = false
): Promise<TScanTarget[]> => {
  const targets: TScanTarget[] = [];
  const ports = parsePorts(targetConfig.ports);
  const blockPrivate = shouldBlockPrivateIps(hasGateway);

  if (targetConfig.domains) {
    for (const domain of targetConfig.domains) {
      // eslint-disable-next-line no-await-in-loop
      const resolvedIps = await resolveDomain(domain);

      if (blockPrivate) {
        // When blocking private IPs, only use public IPs and never pass raw domains
        // to scanEndpoint — it would re-resolve via system DNS, bypassing the check.
        const publicIps = resolvedIps.filter((ip) => !isPrivateIp(ip));

        for (const ip of publicIps) {
          for (const port of ports) {
            targets.push({
              host: ip,
              port,
              isResolved: true,
              originalTarget: domain,
              sniHostname: domain
            });
          }
        }

        // eslint-disable-next-line no-continue
        continue;
      }

      if (resolvedIps.length === 0) {
        for (const port of ports) {
          targets.push({
            host: domain,
            port,
            isResolved: false,
            originalTarget: domain
          });
        }
      } else {
        for (const ip of resolvedIps) {
          for (const port of ports) {
            targets.push({
              host: ip,
              port,
              isResolved: true,
              originalTarget: domain,
              sniHostname: domain
            });
          }
        }
      }
    }
  }

  if (targetConfig.ipRanges) {
    for (const range of targetConfig.ipRanges) {
      // expandCIDR returns its input unchanged when it can't parse it, and the TLS connect would resolve that as a hostname.
      const expandedIps = expandCIDR(range).filter((ip) => net.isIP(ip) !== 0);
      const ips = blockPrivate ? expandedIps.filter((ip) => !isPrivateIp(ip)) : expandedIps;

      for (const ip of ips) {
        for (const port of ports) {
          targets.push({
            host: ip,
            port,
            isResolved: true,
            originalTarget: range
          });
        }
      }
    }
  }

  return targets;
};

export const computeLocationFingerprint = (
  locationType: PkiInstallationLocationType,
  locationDetails: TPkiInstallationLocationDetails,
  gatewayId?: string
): string => {
  const parts: string[] = [locationType];

  if (locationDetails.ipAddress) parts.push(`ip:${locationDetails.ipAddress}`);
  if (locationDetails.fqdn) parts.push(`fqdn:${locationDetails.fqdn}`);
  if (locationDetails.port) parts.push(`port:${locationDetails.port}`);
  if (locationDetails.hostIdentifier) parts.push(`host:${locationDetails.hostIdentifier}`);
  if (locationDetails.filePath) parts.push(`path:${locationDetails.filePath}`);
  if (gatewayId) parts.push(`gw:${gatewayId}`);

  const input = parts.join("|");
  return crypto.createHash("sha256").update(input).digest("hex");
};

const sortKeysDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortKeysDeep((value as Record<string, unknown>)[key])])
    );
  }
  return value;
};

export type TDiscoveryEditableFields = Pick<
  TPkiDiscoveryConfigs,
  | "name"
  | "description"
  | "targetConfig"
  | "isAutoScanEnabled"
  | "scanIntervalDays"
  | "gatewayId"
  | "gatewayPoolId"
  | "isActive"
>;

// Scan runs rewrite the status columns and the updatedAt trigger fires on every write, so a stale-save check hashes
// only what an editor can change. Keys are sorted because jsonb does not keep the order the API received.
export const discoveryEditVersion = (job: TDiscoveryEditableFields): string =>
  crypto
    .createHash("sha256")
    .update(
      JSON.stringify(
        sortKeysDeep({
          name: job.name,
          description: job.description ?? null,
          targetConfig: job.targetConfig ?? null,
          isAutoScanEnabled: job.isAutoScanEnabled,
          scanIntervalDays: job.scanIntervalDays ?? null,
          gatewayId: job.gatewayId ?? null,
          gatewayPoolId: job.gatewayPoolId ?? null,
          isActive: job.isActive
        })
      )
    )
    .digest("hex");
