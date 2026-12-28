export interface CertificateNameData {
  altNames?: string | null;
  commonName?: string | null;
  certificateAltNames?: string | null;
  certificateCommonName?: string | null;
}

interface DisplayNameResult {
  originalDisplayName: string;
  displayName: string;
  isTruncated: boolean;
}

/**
 * Extracts and formats the display name for a certificate from SAN/CN data
 * @param cert - Certificate object with potential altNames/commonName fields
 * @param maxLength - Maximum length before truncating (default: 64)
 * @param fallback - Fallback text when no name is found (default: "—")
 * @returns Object with original name, truncated name, and truncation flag
 */
export const getCertificateDisplayName = (
  cert: CertificateNameData,
  maxLength: number = 64,
  fallback: string = "—"
): DisplayNameResult => {
  // Extract original display name - prioritize SAN over CN
  let originalDisplayName = fallback;

  // Handle different property name variations
  const altNames = cert.altNames || cert.certificateAltNames;
  const commonName = cert.commonName || cert.certificateCommonName;

  if (altNames && altNames.trim()) {
    originalDisplayName = altNames.trim();
  } else if (commonName && commonName.trim()) {
    originalDisplayName = commonName.trim();
  }

  // Handle truncation
  let displayName = originalDisplayName;
  let isTruncated = false;

  if (originalDisplayName.length > maxLength) {
    displayName = `${originalDisplayName.substring(0, maxLength)}...`;
    isTruncated = true;
  }

  return {
    originalDisplayName,
    displayName,
    isTruncated
  };
};

export const getCertificateLabel = (
  cert: CertificateNameData & { friendlyName?: string | null },
  serialNumber: string
) =>
  getCertificateDisplayName(cert, undefined, cert.friendlyName || serialNumber).originalDisplayName;
