import {
  ArrowLeftRight,
  Cable,
  ClipboardList,
  Cog,
  FileCheck,
  FileKey,
  HardDrive,
  IdCardLanyard,
  Layers,
  Lock,
  MapPin,
  Plug,
  ScanSearch,
  ScrollText,
  Search,
  Shield,
  Tag,
  User,
  Users,
  Webhook
} from "lucide-react";

import type { Submenu } from "./types";

// --- Shared submenu definitions ---

export const PROJECT_ACCESS_CONTROL_SUBMENU: Submenu = {
  title: "Access Control",
  pathSuffix: "access-management",
  defaultTab: "members",
  activeMatch: /\/members\/|\/groups\/|\/identities\/|\/roles\//,
  items: [
    { label: "Users", icon: User, tab: "members", activeMatch: /\/members\// },
    { label: "Groups", icon: Users, tab: "groups", activeMatch: /\/groups\// },
    {
      label: "Machine Identities",
      icon: HardDrive,
      tab: "identities",
      activeMatch: /\/identities\//
    },
    { label: "Roles", icon: IdCardLanyard, tab: "roles", activeMatch: /\/roles\// }
  ]
};

export const INFRA_MANAGER_ACCESS_CONTROL_SUBMENU: Submenu = {
  ...PROJECT_ACCESS_CONTROL_SUBMENU,
  activeMatch: /\/members\/|\/groups\/|\/roles\//,
  items: PROJECT_ACCESS_CONTROL_SUBMENU.items.filter((item) => item.tab !== "identities")
};

export const CERT_MANAGER_ACCESS_CONTROL_SUBMENU: Submenu = {
  title: "Access Control",
  pathSuffix: "access-management",
  defaultTab: "members",
  activeMatch: /\/members\/|\/groups\/|\/identities\//,
  items: [
    { label: "Users", icon: User, tab: "members", activeMatch: /\/members\// },
    { label: "Groups", icon: Users, tab: "groups", activeMatch: /\/groups\// },
    {
      label: "Machine Identities",
      icon: HardDrive,
      tab: "identities",
      activeMatch: /\/identities\//
    }
  ]
};

export const SM_SETTINGS_SUBMENU: Submenu = {
  title: "Settings",
  pathSuffix: "settings",
  defaultTab: "tab-project-general",
  items: [
    { label: "General", icon: Cog, tab: "tab-project-general" },
    { label: "Environments", icon: Layers, tab: "tab-secret-environments" },
    { label: "Tags", icon: Tag, tab: "tab-secret-tags" },
    { label: "Policies", icon: Shield, tab: "tab-secret-policies" },
    { label: "Encryption", icon: Lock, tab: "tab-project-encryption" },
    { label: "Workflow Integrations", icon: Plug, tab: "tab-workflow-integrations" },
    { label: "Webhooks", icon: Webhook, tab: "tab-project-webhooks" }
  ]
};

export const AGENT_VAULT_SETTINGS_SUBMENU: Submenu = {
  title: "Settings",
  pathSuffix: "settings",
  defaultTab: "tab-project-general",
  items: [
    { label: "General", icon: Cog, tab: "tab-project-general" },
    { label: "Session Logs", icon: ScrollText, tab: "tab-session-logs" }
  ]
};

// --- Cert manager submenus ---

export const CERT_CERTIFICATES_SUBMENU: Submenu = {
  title: "Certificates",
  pathSuffix: "policies",
  defaultTab: "certificates",
  items: [
    { label: "Certificates", icon: FileKey, tab: "certificates" },
    { label: "Certificate Requests", icon: FileCheck, tab: "certificate-requests" },
    { label: "Certificate Profiles", icon: ClipboardList, tab: "profiles" },
    { label: "Certificate Policies", icon: Shield, tab: "policies" }
  ]
};

export const CERT_DISCOVERY_SUBMENU: Submenu = {
  title: "Discovery",
  pathSuffix: "discovery",
  defaultTab: "jobs",
  items: [
    { label: "Jobs", icon: Search, tab: "jobs" },
    { label: "Installations", icon: MapPin, tab: "installations" }
  ]
};

export const CERT_APPROVALS_SUBMENU: Submenu = {
  title: "Approvals",
  pathSuffix: "approvals",
  defaultTab: "requests",
  items: [
    { label: "Requests", icon: FileCheck, tab: "requests" },
    { label: "Policies", icon: Shield, tab: "policies" }
  ]
};

export const CERT_INTEGRATIONS_SUBMENU: Submenu = {
  title: "Integrations",
  pathSuffix: "integrations",
  defaultTab: "app-connections",
  items: [
    { label: "App Connections", icon: Cable, tab: "app-connections" },
    { label: "Certificate Syncs", icon: ArrowLeftRight, tab: "pki-syncs" }
  ]
};

// --- Secret scanning submenus ---

export const SECRET_SCANNING_SETTINGS_SUBMENU: Submenu = {
  title: "Settings",
  pathSuffix: "settings",
  defaultTab: "general",
  items: [
    { label: "General", icon: Cog, tab: "general" },
    { label: "Scanning Settings", icon: ScanSearch, tab: "scanning-settings" }
  ]
};

// With a single project there is no project to rename or delete, so General is left out.
const SECRET_SCANNING_SINGLE_PROJECT_SETTINGS_SUBMENU: Submenu = {
  title: "Settings",
  pathSuffix: "settings",
  defaultTab: "scanning-settings",
  items: [{ label: "Scanning Settings", icon: ScanSearch, tab: "scanning-settings" }]
};

export const getSecretScanningSettingsSubmenu = (hasMultipleProjects: boolean): Submenu =>
  hasMultipleProjects
    ? SECRET_SCANNING_SETTINGS_SUBMENU
    : SECRET_SCANNING_SINGLE_PROJECT_SETTINGS_SUBMENU;
