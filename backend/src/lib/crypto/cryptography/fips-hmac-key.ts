import { crypto } from "./crypto";

// The OpenSSL 3.5 FIPS Provider is validated with hmac-key-check on, so in FIPS mode every HMAC with a key under
// 112 bits fails inside OpenSSL with "invalid key length".
export const FIPS_MIN_HMAC_KEY_BYTES = 14;

export const isHmacKeyTooShortForFips = (key: string | Buffer) =>
  crypto.isFipsModeEnabled({ skipInitializationCheck: true }) && Buffer.byteLength(key) < FIPS_MIN_HMAC_KEY_BYTES;

export const fipsHmacKeyTooShortMessage = (what: string) =>
  `${what} must be at least ${FIPS_MIN_HMAC_KEY_BYTES} bytes long, because this instance runs in FIPS mode.`;
