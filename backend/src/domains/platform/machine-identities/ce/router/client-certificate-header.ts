import { IncomingHttpHeaders } from "node:http";

const RFC9440_BYTE_SEQUENCE = /^:([A-Za-z0-9+/]+={0,2}):$/;

const rfc9440ItemToPem = (item: string): string | null => {
  const base64 = RFC9440_BYTE_SEQUENCE.exec(item.trim())?.[1];
  const lines = base64?.match(/.{1,64}/g);
  if (!lines) return null;
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----`;
};

// IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_HEADER_KEY and IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_CHAIN_HEADER_KEY: the
// headers a TLS-terminating proxy forwards the client certificate and its chain in.
export type TClientCertificateHeaderKeys = { leafHeaderKey?: string; chainHeaderKey?: string };

// Cloudflare forwards RFC 9440 (leaf in one header, intermediates in another) where nginx and AWS ALB
// send a URL-encoded PEM chain. A malformed RFC 9440 value is returned unchanged so it fails like any
// unreadable certificate.
export const readClientCertificateHeader = (
  headers: IncomingHttpHeaders,
  { leafHeaderKey, chainHeaderKey }: TClientCertificateHeaderKeys
): string | undefined => {
  const leaf = leafHeaderKey ? headers[leafHeaderKey.toLowerCase()] : undefined;
  if (typeof leaf !== "string") return undefined;
  if (!leaf.startsWith(":")) return leaf;

  const chain = chainHeaderKey ? headers[chainHeaderKey.toLowerCase()] : undefined;
  const items = [leaf, ...(typeof chain === "string" && chain.trim() ? chain.split(",") : [])];
  const pems = items.map(rfc9440ItemToPem);
  if (pems.some((pem) => pem === null)) return leaf;
  return pems.join("\n");
};
