import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";

import { createNotification } from "@app/components/notifications";
import { CreateOrgModal } from "@app/components/organization/CreateOrgModal";
import { PageTitle } from "@app/components/PageTitle";
import { PageLoader } from "@app/components/v3";
import {
  clearCreatedOrganizationListCache,
  prepareCreatedOrganizationMfaHandoff
} from "@app/helpers/organizationCreation";
import { consumeLoginRedirectUrl } from "@app/helpers/sessionStorage";
import {
  fetchOrganizations,
  organizationKeys,
  useCreateOrg,
  useSelectOrganization
} from "@app/hooks/api";

const PERSONAL_ORG_NAME = "Personal Org";
// A useRef gate resets on a full unmount/remount; this sessionStorage flag survives it, so an
// interrupted-then-remounted page can't fire a second createOrg and leave a duplicate org behind.
const CREATION_STARTED_KEY = "personalOrgCreationStarted";

const generatePersonalOrgName = (existingNames: string[]) => {
  const taken = new Set(existingNames.map((name) => name.trim().toLowerCase()));
  const isTaken = (candidate: string) => taken.has(candidate.trim().toLowerCase());

  if (!isTaken(PERSONAL_ORG_NAME)) return PERSONAL_ORG_NAME;

  let suffix = 1;
  while (isTaken(`${PERSONAL_ORG_NAME} ${suffix}`)) {
    suffix += 1;
  }
  return `${PERSONAL_ORG_NAME} ${suffix}`;
};

export const NoOrgPage = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const { mutateAsync: createOrg } = useCreateOrg({ invalidate: false });
  const { mutateAsync: selectOrg } = useSelectOrganization({ deferLoginRedirect: true });

  // Guards against React strict-mode's double-invoke (and re-renders) creating two orgs.
  const hasRun = useRef(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (hasRun.current) return;

    hasRun.current = true;

    if (sessionStorage.getItem(CREATION_STARTED_KEY)) return;
    sessionStorage.setItem(CREATION_STARTED_KEY, "true");

    const createPersonalOrg = async () => {
      const existingOrgs = await fetchOrganizations().catch(() => []);
      const orgName = generatePersonalOrgName(existingOrgs.map((org) => org.name));

      let organization;
      try {
        organization = await createOrg({ name: orgName });
      } catch {
        // Nothing was created, so reset both guards and let the user create an org manually.
        createNotification({
          text: "Couldn't create your organization automatically. Please create one below.",
          type: "error"
        });
        setFailed(true);
        hasRun.current = false;
        sessionStorage.removeItem(CREATION_STARTED_KEY);
        return;
      }

      try {
        const result = await selectOrg({ organizationId: organization.id });
        if (result.isMfaEnabled) {
          navigate({
            to: "/login/select-organization",
            search: prepareCreatedOrganizationMfaHandoff(queryClient, organization.id, result)
          });
          return;
        }

        localStorage.setItem("orgData.id", organization.id);
        const continuation = consumeLoginRedirectUrl(organization.id);
        if (continuation) {
          window.location.assign(continuation);
          return;
        }

        navigate({
          to: "/organizations/$orgId/projects",
          params: { orgId: organization.id }
        });
      } catch {
        // The org was created but selecting it failed. Showing CreateOrgModal here would create a
        // second, orphaned org, so refresh the cached org list and hand off to the org picker,
        // which auto-selects the now-existing single org and finishes login.
        createNotification({
          text: "Created your organization, but couldn't open it automatically. Redirecting...",
          type: "error"
        });
        await queryClient.invalidateQueries({ queryKey: organizationKeys.getUserOrganizations });
        clearCreatedOrganizationListCache(queryClient);
        navigate({ to: "/login/select-organization" });
      } finally {
        sessionStorage.removeItem(CREATION_STARTED_KEY);
      }
    };

    createPersonalOrg();
  }, [createOrg, selectOrg, navigate, queryClient]);

  return (
    <>
      <PageTitle title={t("page-titles.create-organization")} />
      <link rel="icon" href="/infisical.ico" />
      <div className="min-h-dvh bg-page">
        {failed ? (
          <CreateOrgModal isOpen logoutOnClose />
        ) : (
          <div className="h-dvh">
            <PageLoader text="Setting up your organization..." />
          </div>
        )}
      </div>
    </>
  );
};
