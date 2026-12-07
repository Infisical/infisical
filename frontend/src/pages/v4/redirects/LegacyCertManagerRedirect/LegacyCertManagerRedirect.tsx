import { Button } from "@infisical/cipher/ui/button";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Navigate, useLocation, useParams, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import { LEGACY_PKI_DEPRECATION_DATE } from "@app/const/legacyPkiDeprecation";
import { toV3Href } from "@app/helpers/v4Bridge";

import { useV4Mode } from "../../data/adapters";
import { v4Path } from "../../links";
import { useSwitchToClassic } from "../../shell/switch-to-classic";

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

const LegacyPkiNotice = ({ resource }: { resource: string }) => {
  const { pathname } = useLocation();
  const switchToClassic = useSwitchToClassic();
  const live = useV4Mode() === "live";
  return (
    <>
      <PageTitle title={resource} />
      <EmptyState
        icon="archive"
        title={`${resource} are only in the classic app`}
        description={`${live ? "Switching moves this browser to the classic UI for the whole app. " : ""}They're removed on ${LEGACY_PKI_DEPRECATION_DATE}.`}
        actions={
          live && (
            <Button onClick={() => switchToClassic(toV3Href(pathname), "legacy-notice")}>
              Switch to classic UI
            </Button>
          )
        }
      />
    </>
  );
};

export const LegacyCertificateTemplatesNotice = () => (
  <LegacyPkiNotice resource="Certificate templates" />
);

export const LegacySubscribersNotice = () => <LegacyPkiNotice resource="Subscribers" />;

export const LegacyPkiCollectionRedirect = () => <ToCertManagerPage page="inventory" />;
