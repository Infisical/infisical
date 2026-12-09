import { Navigate, useParams } from "@tanstack/react-router";

import { v4Path } from "../../links";

export const ProductSettingsTabRedirect = () => {
  const { orgId } = useParams({ from: v4Path("/organizations/$orgId") });
  return (
    <Navigate
      replace
      to={v4Path("/organizations/$orgId/settings")}
      params={{ orgId }}
      search={{ selectedTab: "product-settings" }}
    />
  );
};
