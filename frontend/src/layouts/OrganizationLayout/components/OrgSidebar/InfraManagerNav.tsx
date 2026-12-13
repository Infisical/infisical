import { Database, LayoutDashboard, ListChecks, Settings, Shield, Variable } from "lucide-react";

import { ProjectNavList } from "./ProjectNavLink";
import { INFRA_MANAGER_ACCESS_CONTROL_SUBMENU } from "./submenus";
import type { NavItem, Submenu } from "./types";

export const InfraManagerNav = ({
  onSubmenuOpen
}: {
  onSubmenuOpen: (submenu: Submenu) => void;
}) => {
  const items: NavItem[] = [
    { label: "Overview", icon: LayoutDashboard, pathSuffix: "overview" },
    { label: "Runs", icon: ListChecks, pathSuffix: "runs" },
    { label: "State", icon: Database, pathSuffix: "state" },
    { label: "Variables", icon: Variable, pathSuffix: "variables" },
    {
      label: "Access Control",
      icon: Shield,
      pathSuffix: "access-management",
      activeMatch: /\/groups\/|\/members\/|\/roles\//,
      submenu: INFRA_MANAGER_ACCESS_CONTROL_SUBMENU
    },
    { label: "Settings", icon: Settings, pathSuffix: "settings" }
  ];
  return <ProjectNavList items={items} onSubmenuOpen={onSubmenuOpen} />;
};
