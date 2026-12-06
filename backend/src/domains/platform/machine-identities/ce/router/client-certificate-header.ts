import { IncomingHttpHeaders } from "node:http";

import { getConfig } from "@app/lib/config/env";

const RFC9440_BYTE_SEQUENCE = /^:([A-Za-z0-9+/]+={0,2}):$/;

const rfc9440ItemToPem = (item: string): string | null => {
  const base64 = RFC9440_BYTE_SEQUENCE.exec(item.trim())?.[1];
  const lines = base64?.match(/.{1,64}/g);
  if (!lines) return null;
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----`;
};

// Cloudflare forwards RFC 9440 (leaf in one header, intermediates in another) where nginx and AWS ALB
// send a URL-encoded PEM chain. A malformed RFC 9440 value is returned unchanged so it fails like any
// unreadable certificate.
export const readClientCertificateHeader = (headers: IncomingHttpHeaders): string | undefined => {
  const {
    IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_HEADER_KEY: leafHeaderKey,
    IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_CHAIN_HEADER_KEY: chainHeaderKey
  } = getConfig();

  const leaf = leafHeaderKey ? headers[leafHeaderKey.toLowerCase()] : undefined;
  if (typeof leaf !== "string") return undefined;
  if (!leaf.startsWith(":")) return leaf;

  const chain = chainHeaderKey ? headers[chainHeaderKey.toLowerCase()] : undefined;
  const items = [leaf, ...(typeof chain === "string" && chain.trim() ? chain.split(",") : [])];
  const pems = items.map(rfc9440ItemToPem);
  if (pems.some((pem) => pem === null)) return leaf;
  return pems.join("\n");
};
