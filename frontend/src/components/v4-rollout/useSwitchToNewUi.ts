import { useLocation, useNavigate, useParams, useRouteContext } from "@tanstack/react-router";

import { createNotification } from "@app/components/notifications";
import { setV4Preference } from "@app/helpers/v4AppFlag";
import { toV4Href } from "@app/helpers/v4Bridge";
import type { V4SwitchSource } from "@app/lib/analytics";

export const useSwitchToNewUi = (source: V4SwitchSource) => {
  const navigate = useNavigate();
  const location = useLocation();
  const sessionOrgId = useRouteContext({
    from: "/_authenticate",
    select: (context) => context.organizationId
  });
  // On an org page the token can still name the previous org until the page switches it.
  const pageOrgId = useParams({ strict: false, select: (params) => params.orgId });
  const orgId = pageOrgId ?? sessionOrgId;

  return () => {
    if (!setV4Preference(true, { source, orgId })) {
      createNotification({
        type: "error",
        text: "Couldn't switch to the new UI. This browser blocked saving the setting."
      });
      return;
    }
    const target = toV4Href(location.href);
    if (target !== location.href) {
      navigate({ href: target, replace: true });
      return;
    }
    createNotification({
      type: "info",
      text: "This page isn't in the new UI yet, so you're on the organization overview."
    });
    navigate({ href: orgId ? toV4Href(`/organizations/${orgId}/projects`) : "/v4" });
  };
};
