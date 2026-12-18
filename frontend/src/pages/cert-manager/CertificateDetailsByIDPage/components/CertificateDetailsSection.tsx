import {
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  CopyButton,
  Detail,
  DetailGroup,
  DetailLabel,
  DetailValue
} from "@app/components/v3";
import {
  CertExtendedKeyUsageType,
  EXTENDED_KEY_USAGE_LABELS
} from "@app/helpers/certificateConstants";
import { useGetCertificateById } from "@app/hooks/api";
import {
  CertKeyAlgorithm,
  certKeyAlgorithmToNameMap,
  certSignatureAlgorithmToNameMap
} from "@app/hooks/api/certificates";
import { camelCaseToSpaces, toTitleCase } from "@app/lib/fn/string";
import { CustomExtensionList } from "@app/pages/cert-manager/components/CustomExtensionList";

type Props = {
  certificateId: string;
};

// Preserve list for key usage terms that need special formatting
// These terms have acronyms or specific capitalization that shouldn't be converted from camelCase
const KEY_USAGE_DISPLAY_MAP: Record<string, string> = {
  cRLSign: "CRL Sign",
  crl_sign: "CRL Sign",
  kdcAuth: EXTENDED_KEY_USAGE_LABELS[CertExtendedKeyUsageType.KDC_AUTH],
  [CertExtendedKeyUsageType.KDC_AUTH]: EXTENDED_KEY_USAGE_LABELS[CertExtendedKeyUsageType.KDC_AUTH]
};

export const CertificateDetailsSection = ({ certificateId }: Props) => {
  const { data, isLoading } = useGetCertificateById(certificateId);

  const formatKeyUsage = (usage: string): string => {
    if (KEY_USAGE_DISPLAY_MAP[usage]) {
      return KEY_USAGE_DISPLAY_MAP[usage];
    }
    return toTitleCase(camelCaseToSpaces(usage).replace(/_/g, " "));
  };

  if (isLoading) {
    return (
      <div className="flex flex-col gap-5">
        {["subject", "extensions", "crypto"].map((id) => (
          <Card key={id}>
            <CardContent className="flex items-center justify-center py-8">
              <p className="text-sm text-muted">Loading...</p>
            </CardContent>
          </Card>
        ))}
      </div>
    );
  }

  if (!data?.certificate) {
    return null;
  }

  const { certificate } = data;

  // Parse SANs from the altNames or subjectAltNames string
  const getSanList = () => {
    if (certificate.altNames) {
      return certificate.altNames.split(",").map((s) => s.trim());
    }
    if (certificate.subjectAltNames) {
      return certificate.subjectAltNames.split(",").map((s) => s.trim());
    }
    return [];
  };
  const sanList = getSanList();

  return (
    <>
      {/* Subject Attributes Card */}
      <Card>
        <CardHeader className="border-b">
          <CardTitle>Subject Attributes</CardTitle>
          <CardDescription>Distinguished name attributes</CardDescription>
        </CardHeader>
        <CardContent>
          <DetailGroup>
            {certificate.subject && (
              <div className="grid grid-cols-2 gap-4">
                <DetailGroup>
                  <Detail>
                    <DetailLabel>Organization</DetailLabel>
                    <DetailValue>
                      {certificate.subject.organization || <span className="text-muted">—</span>}
                    </DetailValue>
                  </Detail>
                  <Detail>
                    <DetailLabel>Country</DetailLabel>
                    <DetailValue>
                      {certificate.subject.country || <span className="text-muted">—</span>}
                    </DetailValue>
                  </Detail>
                  <Detail>
                    <DetailLabel>Locality</DetailLabel>
                    <DetailValue>
                      {certificate.subject.locality || <span className="text-muted">—</span>}
                    </DetailValue>
                  </Detail>
                </DetailGroup>
                <DetailGroup>
                  <Detail>
                    <DetailLabel>Organizational Unit</DetailLabel>
                    <DetailValue>
                      {certificate.subject.organizationalUnit || (
                        <span className="text-muted">—</span>
                      )}
                    </DetailValue>
                  </Detail>
                  <Detail>
                    <DetailLabel>State</DetailLabel>
                    <DetailValue>
                      {certificate.subject.state || <span className="text-muted">—</span>}
                    </DetailValue>
                  </Detail>
                </DetailGroup>
              </div>
            )}
            <Detail>
              <DetailLabel>Domain Components</DetailLabel>
              <DetailValue>
                {certificate.subject?.domainComponents?.length ? (
                  <div className="flex flex-wrap gap-1">
                    {certificate.subject.domainComponents.map((dc) => (
                      <Badge key={dc} variant="neutral">
                        {dc}
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <span className="text-muted">—</span>
                )}
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Subject Alternative Names</DetailLabel>
              <DetailValue>
                {sanList.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {sanList.map((san) => (
                      <Badge key={san} variant="neutral">
                        {san}
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <span className="text-muted">—</span>
                )}
              </DetailValue>
            </Detail>
          </DetailGroup>
        </CardContent>
      </Card>

      {/* Extensions Card */}
      <Card>
        <CardHeader className="border-b">
          <CardTitle>Extensions</CardTitle>
          <CardDescription>Certificate extensions and key usage</CardDescription>
        </CardHeader>
        <CardContent>
          <DetailGroup>
            <div className="grid grid-cols-2 gap-4">
              <Detail>
                <DetailLabel>Basic Constraints</DetailLabel>
                <DetailValue>
                  {certificate.basicConstraints ? (
                    `CA:${certificate.basicConstraints.isCA ? "TRUE" : "FALSE"}`
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </DetailValue>
              </Detail>
              <Detail>
                <DetailLabel>Path Length</DetailLabel>
                <DetailValue>
                  {certificate.basicConstraints?.pathLength !== undefined ? (
                    certificate.basicConstraints.pathLength
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </DetailValue>
              </Detail>
            </div>
            <Detail>
              <DetailLabel>Key Usage</DetailLabel>
              <DetailValue>
                {certificate.keyUsages && certificate.keyUsages.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {certificate.keyUsages.map((usage) => (
                      <Badge key={usage} variant="neutral">
                        {formatKeyUsage(usage)}
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <span className="text-muted">—</span>
                )}
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Extended Key Usage</DetailLabel>
              <DetailValue>
                {certificate.extendedKeyUsages && certificate.extendedKeyUsages.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {certificate.extendedKeyUsages.map((usage) => (
                      <Badge key={usage} variant="neutral">
                        {formatKeyUsage(usage)}
                      </Badge>
                    ))}
                  </div>
                ) : (
                  <span className="text-muted">—</span>
                )}
              </DetailValue>
            </Detail>
            {Boolean(certificate.customExtensions?.length) && (
              <Detail>
                <DetailLabel>Custom Extensions</DetailLabel>
                <DetailValue>
                  <CustomExtensionList extensions={certificate.customExtensions ?? []} />
                </DetailValue>
              </Detail>
            )}
          </DetailGroup>
        </CardContent>
      </Card>

      {/* Cryptographic Info Card */}
      <Card>
        <CardHeader className="border-b">
          <CardTitle>Cryptographic Info</CardTitle>
          <CardDescription>Algorithms and fingerprints</CardDescription>
        </CardHeader>
        <CardContent>
          <DetailGroup>
            <div className="grid grid-cols-2 gap-4">
              <Detail>
                <DetailLabel>Key Algorithm</DetailLabel>
                <DetailValue>
                  {certificate.keyAlgorithm ? (
                    certKeyAlgorithmToNameMap[certificate.keyAlgorithm as CertKeyAlgorithm] ||
                    certificate.keyAlgorithm
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </DetailValue>
              </Detail>
              <Detail>
                <DetailLabel>Signature Algorithm</DetailLabel>
                <DetailValue>
                  {certificate.signatureAlgorithm ? (
                    certSignatureAlgorithmToNameMap[certificate.signatureAlgorithm] ||
                    certificate.signatureAlgorithm
                  ) : (
                    <span className="text-muted">—</span>
                  )}
                </DetailValue>
              </Detail>
            </div>
            {certificate.fingerprints && (
              <>
                <Detail>
                  <DetailLabel>SHA-256 Fingerprint</DetailLabel>
                  <DetailValue className="flex items-center gap-2 font-mono">
                    {certificate.fingerprints.sha256 || <span className="text-muted">—</span>}
                    {certificate.fingerprints.sha256 && (
                      <CopyButton
                        value={certificate.fingerprints.sha256}
                        ariaLabel="Copy SHA-256 fingerprint"
                      />
                    )}
                  </DetailValue>
                </Detail>
                <Detail>
                  <DetailLabel>SHA-1 Fingerprint</DetailLabel>
                  <DetailValue className="flex items-center gap-2 font-mono">
                    {certificate.fingerprints.sha1 || <span className="text-muted">—</span>}
                    {certificate.fingerprints.sha1 && (
                      <CopyButton
                        value={certificate.fingerprints.sha1}
                        ariaLabel="Copy SHA-1 fingerprint"
                      />
                    )}
                  </DetailValue>
                </Detail>
              </>
            )}
          </DetailGroup>
        </CardContent>
      </Card>
    </>
  );
};
