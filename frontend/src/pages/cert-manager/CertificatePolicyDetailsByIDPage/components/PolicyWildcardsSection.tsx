import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Detail,
  DetailGroup,
  DetailLabel,
  DetailValue
} from "@app/components/v3";
import { TCertificatePolicy } from "@app/hooks/api/certificatePolicies";
import { WildcardsBlockedBadge } from "@app/pages/cert-manager/PoliciesPage/components/CertificatePoliciesTab/shared/WildcardsBlockedBadge";

type Props = {
  policy: TCertificatePolicy;
};

export const PolicyWildcardsSection = ({ policy }: Props) => {
  if (policy.allowWildcardCertificates) {
    return null;
  }

  return (
    <Card className="w-full">
      <CardHeader className="border-b">
        <CardTitle>Wildcard Certificates</CardTitle>
        <CardDescription>
          A common name or DNS SAN containing *, such as *.example.com, is refused, even when a rule
          allows it.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <DetailGroup>
          <Detail>
            <DetailLabel>Common Name and DNS SANs</DetailLabel>
            <DetailValue>
              <WildcardsBlockedBadge />
            </DetailValue>
          </Detail>
        </DetailGroup>
      </CardContent>
    </Card>
  );
};
