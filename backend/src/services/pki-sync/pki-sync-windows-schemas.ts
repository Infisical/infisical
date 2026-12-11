import RE2 from "re2";
import { z } from "zod";

import { buildCertificateNameSchemaTestName } from "./pki-sync-certificate-name-fns";

/**
 * Certificate name constraints for the Windows syncs. A Windows Server sync uses the name as the file's base name
 * (the export format appends the extension), so it must be a single path segment: path separators, traversal, and
 * characters Windows forbids in file names are disallowed.
 */
export const WINDOWS_CERTIFICATE_NAMING = {
  NAME_PATTERN: new RE2("^[a-zA-Z0-9._-]{1,200}$"),
  FORBIDDEN_CHARACTERS: '/\\\0:*?"<>|',
  MAX_NAME_LENGTH: 200,
  MIN_NAME_LENGTH: 1,
  ALLOWED_CHARACTER_PATTERN: "^[a-zA-Z0-9._-]{1,200}$"
} as const;

// A Windows account name (user or group), e.g. "DOMAIN\\svc", "user@domain.com", "BUILTIN\\Administrators",
// "NT AUTHORITY\\SYSTEM", ".\\localuser". Restricted so it is safe to embed in a command on the host.
export const WINDOWS_IDENTITY = new RE2("^[A-Za-z0-9 ._@$\\\\-]+$");

export const buildWindowsIdentitySchema = (message: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine((v) => WINDOWS_IDENTITY.test(v), { message });

export const buildWindowsCertificateNameSchema = (message: string) =>
  z
    .string()
    .trim()
    .min(1, "Certificate name schema is required")
    .refine(
      (schema) => {
        const testName = buildCertificateNameSchemaTestName(schema);
        const hasForbiddenChars = WINDOWS_CERTIFICATE_NAMING.FORBIDDEN_CHARACTERS.split("").some((char) =>
          testName.includes(char)
        );
        return WINDOWS_CERTIFICATE_NAMING.NAME_PATTERN.test(testName) && !hasForbiddenChars;
      },
      { message }
    );
