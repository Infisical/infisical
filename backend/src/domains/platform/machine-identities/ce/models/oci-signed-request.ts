import RE2 from "re2";

const SIGNATURE_SCHEME = "signature ";
const SIGNATURE_PARAM_REGEX = new RE2('^([A-Za-z]+)\\s*=\\s*"([^"]*)"$');
const OCI_IDENTITY_HOST_REGEX = new RE2("^identity\\.([a-z]{2}-[a-z]+-[1-9])\\.oraclecloud\\.com$");

// The request is replayed to this host, so anything but an OCI Identity endpoint would let a caller point us elsewhere.
export const isOciIdentityHost = (host?: string): boolean => Boolean(host && OCI_IDENTITY_HOST_REGEX.test(host));

const parseOciSignatureParams = (authorizationHeader: string): Map<string, string> | null => {
  const header = authorizationHeader.trim();
  if (!header.slice(0, SIGNATURE_SCHEME.length).toLowerCase().startsWith(SIGNATURE_SCHEME)) return null;

  const params = new Map<string, string>();
  for (const rawParam of header.slice(SIGNATURE_SCHEME.length).split(",")) {
    const match = SIGNATURE_PARAM_REGEX.exec(rawParam.trim());
    if (!match) return null;

    const name = match[1].toLowerCase();
    if (params.has(name)) return null;
    params.set(name, match[2]);
  }

  return params;
};

// The user OCID from the keyId of a user API key signature (<tenancy-ocid>/<user-ocid>/<fingerprint>); null for any
// other or malformed signature, including the security tokens instance and resource principals sign with.
export const getOciSignerUserOcid = (authorizationHeader: string): string | null => {
  const keyId = parseOciSignatureParams(authorizationHeader)?.get("keyid");
  if (!keyId) return null;

  const segments = keyId.split("/");
  if (segments.length !== 3) return null;

  const [tenancyOcid, userOcid, fingerprint] = segments;
  if (!tenancyOcid || !userOcid || !fingerprint) return null;

  return userOcid;
};
