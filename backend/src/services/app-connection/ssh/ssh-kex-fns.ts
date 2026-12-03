import type { KexAlgorithm } from "ssh2";

import { crypto } from "@app/lib/crypto/cryptography";

// ssh2 offers curve25519 first whenever node:crypto exposes diffieHellman, without checking that X25519 is usable.
// X25519 is not FIPS approved, and the OpenSSL 3.5 FIPS module allows it only inside its X25519MLKEM768 TLS hybrid
// (standalone X25519 key generation fails there), so leaving ssh2's defaults in FIPS mode
// either negotiates a non-approved exchange or fails every handshake. Group exchange is left out because the server
// picks the prime, and the FIPS module only accepts the named groups.
export const FIPS_SSH_KEX_ALGORITHMS: KexAlgorithm[] = [
  "ecdh-sha2-nistp256",
  "ecdh-sha2-nistp384",
  "ecdh-sha2-nistp521",
  "diffie-hellman-group14-sha256",
  "diffie-hellman-group16-sha512",
  "diffie-hellman-group18-sha512"
];

export const getSshKexAlgorithms = (): KexAlgorithm[] | undefined =>
  crypto.isFipsModeEnabled() ? [...FIPS_SSH_KEX_ALGORITHMS] : undefined;

export const isNoMatchingKexError = (err: Error) => err.message.includes("no matching key exchange algorithm");

export const fipsSshKexMismatchMessage = (host: string) =>
  `SSH Error: The SSH server at '${host}' offers no key exchange method allowed in FIPS mode. Enable ECDH over NIST P-256, P-384 or P-521, or Diffie-Hellman group 14, 16 or 18, in the server's KexAlgorithms setting.`;
