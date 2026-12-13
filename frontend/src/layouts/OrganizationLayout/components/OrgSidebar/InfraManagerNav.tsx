import { Database, LayoutDashboard, ListChecks, Settings, Variable } from "lucide-react";

import { ProjectNavList } from "./ProjectNavLink";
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
    { label: "Settings", icon: Settings, pathSuffix: "settings" }
  ];
  return <ProjectNavList items={items} onSubmenuOpen={onSubmenuOpen} />;
};
