import { redirect } from "@tanstack/react-router";

export const redirectSettingsTab =
  (settingsTab: string) =>
  ({ search, location }: { search: { selectedTab?: string }; location: { pathname: string } }) => {
    if (search.selectedTab !== "settings") return;
    throw redirect({
      href: `${location.pathname.replace(/\/audit-logs\/?$/, "/settings")}?selectedTab=${settingsTab}`,
      replace: true
    });
  };
