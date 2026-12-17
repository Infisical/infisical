import { useParams } from "@tanstack/react-router";
import {
  ArrowLeft,
  Database,
  Layers,
  LayoutDashboard,
  Play,
  Settings,
  Shield,
  Variable
} from "lucide-react";

import { ProjectNavList } from "./ProjectNavLink";
import { INFRA_MANAGER_ACCESS_CONTROL_SUBMENU } from "./submenus";
import type { NavItem, Submenu } from "./types";

export const InfraManagerNav = ({
  onSubmenuOpen
}: {
  onSubmenuOpen: (submenu: Submenu) => void;
}) => {
  const { stackId } = useParams({ strict: false }) as { stackId?: string };
  // Inside a stack the sidebar lists that stack's pages, so it is always clear which stack a page belongs to.
  const items: NavItem[] = stackId
    ? [
        { label: "All Stacks", icon: ArrowLeft, pathSuffix: "stacks", exactPath: true },
        { label: "Overview", icon: LayoutDashboard, pathSuffix: `stacks/${stackId}/overview` },
        { label: "Runs", icon: Play, pathSuffix: `stacks/${stackId}/runs` },
        { label: "State", icon: Database, pathSuffix: `stacks/${stackId}/state` },
        { label: "Variables", icon: Variable, pathSuffix: `stacks/${stackId}/variables` },
        { label: "Stack Settings", icon: Settings, pathSuffix: `stacks/${stackId}/settings` }
      ]
    : [
        { label: "Stacks", icon: Layers, pathSuffix: "stacks" },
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
