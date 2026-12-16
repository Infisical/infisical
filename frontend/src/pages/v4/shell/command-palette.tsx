import { useMemo, useState } from "react";
import { themes } from "@infisical/cipher/lib/theme-registry";
import {
  CommandMenu,
  type CommandMenuGroup,
  type CommandMenuItem
} from "@infisical/cipher/ui/command-menu";
import { useNavigate } from "@tanstack/react-router";

import {
  OrgPermissionGroupActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { ProjectType } from "@app/hooks/api/projects/types";

import { useValueSearch } from "../components/secret-value-search/use-value-search";
import { useV4Adapter } from "../data/adapters";
import { useV4Session } from "../data/session/contract";
import { orgHref } from "../links";
import { V4_DEMO_ORG_ID } from "../mode";
import { useResolveV4Href } from "../resolveV4Href";
import { useV4ThemeChoice } from "../useV4Theme";
import { withoutNavItems } from "./location";
import {
  agentVaultSections,
  infraSections,
  kmsSections,
  orgSections,
  pamSections,
  pkiSections,
  productHome,
  productOf,
  products,
  productSections,
  projectBase,
  projectHome,
  projectSections,
  scanningSections,
  type ShellNavSection
} from "./navigation";
import { useBlockedProducts, useHiddenProducts } from "./product-access";

export const CommandPalette = ({
  orgId,
  projectId,
  hidden,
  pkiHidden,
  open,
  onOpenChange
}: {
  orgId: string;
  projectId?: string;
  /** Project nav items the sidebar hides from this person, by id. */
  hidden: readonly string[];
  /** Certificate Manager nav items the sidebar hides from this person, by id. */
  pkiHidden: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) => {
  const navigate = useNavigate();
  const resolve = useResolveV4Href();
  const session = useV4Session();
  const access = useV4Adapter("access");
  const { setTheme } = useV4ThemeChoice("command-menu");
  const [groupSearch, setGroupSearch] = useState("");
  const { data: orgPermission } = access.useOrgPermission({ orgId });
  const { data: groupData } = access.useOrgGroups({
    organizationId: orgId,
    limit: 20,
    search: groupSearch,
    enabled: Boolean(
      orgPermission?.permission.can(OrgPermissionGroupActions.Read, OrgPermissionSubjects.Groups)
    )
  });
  const { data: organizationTree } = useV4Adapter("org").useOrganizationsWithSubOrgs();
  const base = orgHref(orgId);
  const project = session.projects.find((entry) => entry.id === projectId);
  const blockedProducts = useBlockedProducts(orgId);
  const hiddenProducts = useHiddenProducts();
  const blocked = new Set([...blockedProducts, ...hiddenProducts]);
  const valueSearch = useValueSearch();
  const showValueSearch = valueSearch.canSearch && !blocked.has(ProjectType.SecretManager);
  const openValueSearch = valueSearch.open;

  const groups = useMemo(() => {
    const go = (path: string, search?: Record<string, string>) =>
      navigate({ to: resolve(`${base}${path}`) as never, search: search as never });
    const pageItems = (
      prefix: string,
      sections: readonly ShellNavSection[],
      scope?: string,
      aliases: readonly string[] = []
    ) =>
      sections.flatMap((section) =>
        section.items.flatMap((item) =>
          [item, ...(item.children ?? [])].map((page): CommandMenuItem => ({
            id: `${prefix}:${page === item ? item.id : `${item.id}:${page.id}`}`,
            label: page.label,
            icon: page.icon,
            kind: "page",
            description: page === item ? scope : [scope, item.label].filter(Boolean).join(" "),
            keywords: [
              page.id,
              ...(page === item ? [] : [item.label]),
              ...(section.label ? [section.label] : []),
              ...aliases
            ],
            onSelect: () => go(page.path, page.search)
          }))
        )
      );
    const projectSectionsOf = (type: ProjectType, id: string) => {
      const projectPath = projectBase(type, id);
      if (type === ProjectType.AgentVault) return agentVaultSections(projectPath);
      if (type === ProjectType.InfraManager) return infraSections(projectPath);
      return type === ProjectType.KMS ? kmsSections(projectPath) : projectSections(projectPath);
    };
    const productPages = (product: (typeof products)[number]) => {
      if (product.type === ProjectType.CertificateManager)
        return withoutNavItems(pkiSections, pkiHidden);
      if (product.type === ProjectType.SecretScanning) return scanningSections;
      if (product.type === ProjectType.PAM) return pamSections;
      if (
        product.type === ProjectType.SecretManager ||
        product.type === ProjectType.KMS ||
        product.type === ProjectType.AgentVault ||
        product.type === ProjectType.InfraManager
      )
        return productSections(product);
      return [];
    };
    const result: CommandMenuGroup[] = [];
    if (
      project &&
      (project.type === ProjectType.SecretManager ||
        project.type === ProjectType.KMS ||
        project.type === ProjectType.AgentVault ||
        project.type === ProjectType.InfraManager)
    ) {
      result.push({
        label: project.name,
        items: pageItems(
          "project",
          withoutNavItems(projectSectionsOf(project.type, project.id), hidden),
          project.name
        )
      });
    }
    result.push({
      label: "Organization",
      items: pageItems("org", orgSections(session.organization.isSubOrganization))
    });
    result.push({
      label: "Products",
      items: products
        .filter((product) => !blocked.has(product.type))
        .flatMap((product) => [
          {
            id: `product:${product.slug}`,
            label: product.label,
            icon: product.icon,
            kind: "page" as const,
            keywords: [...product.keywords],
            onSelect: () => go(productHome(product))
          },
          ...pageItems(
            `product-${product.slug}`,
            productPages(product),
            product.label,
            product.keywords
          )
        ]),
      searchOnly: true,
      limit: 12
    });
    result.push({
      label: "Projects",
      items: session.projects
        .filter(
          (entry) =>
            entry.type === ProjectType.SecretManager ||
            entry.type === ProjectType.KMS ||
            entry.type === ProjectType.AgentVault ||
            entry.type === ProjectType.InfraManager
        )
        .map((entry) => ({
          id: `project-entity:${entry.id}`,
          label: entry.name,
          kind: "project" as const,
          icon: productOf(entry.type).folder,
          description: productOf(entry.type).label,
          onSelect: () => go(projectHome(entry.type, entry.id))
        })),
      searchOnly: true,
      limit: 8
    });
    result.push({
      label: "Groups",
      items: (groupData?.groups ?? []).map((group) => ({
        id: `group:${group.id}`,
        label: group.name,
        kind: "person" as const,
        icon: "user" as const,
        onSelect: () => go(`/groups/${group.id}`)
      })),
      searchOnly: true,
      limit: 8
    });
    if (orgId !== V4_DEMO_ORG_ID) {
      result.push({
        label: "Organizations",
        items: (
          organizationTree?.flatMap((root) => [
            { id: root.id, name: root.name, slug: root.slug, parent: undefined },
            ...root.subOrganizations.map((subOrg) => ({ ...subOrg, parent: root.name }))
          ]) ?? session.organizations.map((entry) => ({ ...entry, slug: "", parent: undefined }))
        )
          .filter((entry) => entry.id !== orgId)
          .map((entry) => ({
            id: `org:${entry.id}`,
            label: entry.name,
            kind: "organization" as const,
            description: entry.parent && `${entry.parent} / Sub-organization`,
            keywords: [entry.slug, ...(entry.parent ? [entry.parent, "sub-organization"] : [])],
            onSelect: () => navigate({ to: resolve(orgHref(entry.id, "/projects")) as never })
          })),
        searchOnly: true,
        limit: 8
      });
    }
    if (showValueSearch)
      result.push({
        label: "Secrets Management",
        items: [
          {
            id: "secrets:search-by-value",
            label: "Search secrets by value",
            icon: "search",
            kind: "action",
            description: "Every project in the organization",
            keywords: ["value", "leaked", "compromised", "locate", "where", "used"],
            onSelect: openValueSearch
          }
        ]
      });
    const pickTheme = (theme: string) => () => setTheme(theme);
    result.push({
      label: "Commands",
      items: [
        ...themes.map((theme) => ({
          id: `theme:${theme.id}`,
          label: `Switch to ${theme.name} theme`,
          icon: theme.scheme === "dark" ? ("moon" as const) : ("sun" as const),
          kind: "action" as const,
          onSelect: pickTheme(theme.id)
        })),
        {
          id: "theme:system",
          label: "Use system theme",
          icon: "monitor",
          kind: "action",
          onSelect: pickTheme("system")
        }
      ]
    });
    return result;
  }, [
    base,
    blocked,
    groupData,
    organizationTree,
    project,
    hidden,
    pkiHidden,
    session,
    orgId,
    navigate,
    resolve,
    setTheme,
    showValueSearch,
    openValueSearch
  ]);

  return (
    <>
      <CommandMenu
        open={open}
        onOpenChange={onOpenChange}
        label="Search Infisical"
        groups={groups}
        onQueryChange={(query) => setGroupSearch(query)}
      />
      {valueSearch.element}
    </>
  );
};
