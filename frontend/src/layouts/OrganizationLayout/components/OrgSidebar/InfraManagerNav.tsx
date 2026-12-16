import { Layers, Settings, Shield, Variable } from "lucide-react";

import { ProjectNavList } from "./ProjectNavLink";
import { INFRA_MANAGER_ACCESS_CONTROL_SUBMENU } from "./submenus";
import type { NavItem, Submenu } from "./types";

export const InfraManagerNav = ({
  onSubmenuOpen
}: {
  onSubmenuOpen: (submenu: Submenu) => void;
}) => {
  const items: NavItem[] = [
    { label: "Stacks", icon: Layers, pathSuffix: "stacks" },
    { label: "Project Variables", icon: Variable, pathSuffix: "variables" },
    {
      label: "Access Control",
      icon: Shield,
      pathSuffix: "access-management",
      activeMatch: /\/groups\/|\/members\/|\/roles\//,
      submenu: INFRA_MANAGER_ACCESS_CONTROL_SUBMENU
    },
    { label: "Project Settings", icon: Settings, pathSuffix: "settings" }
  ];
  return <ProjectNavList items={items} onSubmenuOpen={onSubmenuOpen} />;
};
