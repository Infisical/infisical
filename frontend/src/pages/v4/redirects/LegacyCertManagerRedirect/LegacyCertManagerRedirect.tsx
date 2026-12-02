import { Button } from "@infisical/cipher/ui/button";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Navigate, useLocation, useParams, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import { LEGACY_PKI_DEPRECATION_DATE } from "@app/const/legacyPkiDeprecation";
import { keepInClassic, toV3Href } from "@app/helpers/v4Bridge";

import { v4Path } from "../../links";

const POLICIES_ROUTE = v4Path("/organizations/$orgId/cert-manager/policies");

const TAB_DESTINATIONS = {
  profiles: v4Path("/organizations/$orgId/cert-manager/certificate-profiles"),
  policies: v4Path("/organizations/$orgId/cert-manager/certificate-policies")
} as const;

export const LegacyPoliciesRedirect = () => {
  const { orgId } = useParams({ from: POLICIES_ROUTE });
  const { selectedTab, ...filters } = useSearch({ from: POLICIES_ROUTE });
  const destination = TAB_DESTINATIONS[selectedTab as keyof typeof TAB_DESTINATIONS];
  if (destination) return <Navigate replace to={destination} params={{ orgId }} />;
  if (selectedTab === "certificate-requests")
    return (
      <Navigate
        replace
        to={v4Path("/organizations/$orgId/cert-manager/requests")}
        params={{ orgId }}
      />
    );
  return (
    <Navigate
      replace
      to={v4Path("/organizations/$orgId/cert-manager/inventory")}
      params={{ orgId }}
      search={filters}
    />
  );
};

const ToCertManagerPage = ({ page }: { page: "inventory" }) => {
  const { orgId } = useParams({ from: v4Path("/organizations/$orgId") });
  return (
    <Navigate
      replace
      to={v4Path(`/organizations/$orgId/cert-manager/${page}`)}
      params={{ orgId }}
    />
  );
};

const LegacyPkiNotice = ({ resource, title }: { resource: string; title: string }) => {
  const { pathname } = useLocation();
  const classicHref = toV3Href(pathname);
  return (
    <>
      <PageTitle title={title} />
      <EmptyState
        icon="archive"
        title={`${resource} are only in the classic app`}
        description={`They're removed on ${LEGACY_PKI_DEPRECATION_DATE}.`}
        actions={
          <Button asChild>
            <a href={classicHref} data-open-classic onClick={() => keepInClassic(classicHref)}>
              Open in classic
            </a>
          </Button>
        }
      />
    </>
  );
};

export const LegacyCertificateTemplatesNotice = () => (
  <LegacyPkiNotice resource="Certificate templates" title="Certificate templates" />
);

export const LegacySubscribersNotice = () => (
  <LegacyPkiNotice resource="Subscribers" title="Subscribers" />
);

export const LegacyPkiCollectionRedirect = () => <ToCertManagerPage page="inventory" />;
