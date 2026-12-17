import { urlSlugToProjectType } from "@app/helpers/project";
import type { ProjectType } from "@app/hooks/api/projects/types";

import {
  agentVaultSections,
  infraSections,
  infraStackSections,
  kmsSections,
  orgSections,
  pamSections,
  pkiSections,
  productOf,
  productSections,
  projectSections,
  scanningSections,
  type ShellLevel,
  type ShellNavItem,
  type ShellNavSection
} from "./navigation";

export type ShellLocation = {
  level: ShellLevel;
  sections: readonly ShellNavSection[];
  current?: ShellNavItem;
  /** The expandable row that holds current, such as Settings. */
  group?: ShellNavItem;
  product?: ProjectType;
  projectId?: string;
  /** Set inside a stack, whose pages get a sidebar level of their own under the project's. */
  stackId?: string;
  projectSections?: readonly ShellNavSection[];
};

export const withoutNavItems = (
  sections: readonly ShellNavSection[],
  itemIds: readonly string[]
): ShellNavSection[] => {
  const hidden = new Set(itemIds);
  return sections
    .map((section) => ({
      ...section,
      items: section.items
        .filter((item) => !hidden.has(item.id))
        .map((item) => {
          if (!item.children) return item;
          const children = item.children.filter((child) => !hidden.has(child.id));
          if (children.length > 1) return { ...item, children };
          // A group whose children open different pages has to land on the one that's left.
          const [only] = children;
          return only
            ? { ...item, path: only.path, search: only.search, children: undefined }
            : { ...item, children: undefined };
        })
    }))
    .filter((section) => section.items.length > 0);
};

const navRows = (sections: readonly ShellNavSection[]) =>
  sections.flatMap((section) =>
    section.items.flatMap((item) =>
      (item.children ?? [item]).map((row) => ({ row, group: item.children && item }))
    )
  );

export const withoutNavItem = (location: ShellLocation, itemId: string): ShellLocation => {
  const sections = withoutNavItems(location.sections, [itemId]);
  const rows = navRows(sections);
  const { current } = location;
  const kept = rows.find(({ row }) => row.id === current?.id);
  if (kept) return { ...location, sections, group: kept.group };
  // A page opened on a view the caller can't use shows them their own view, so that row stands in.
  const samePage = rows.filter(({ row }) => row.path === current?.path);
  const standIn =
    samePage.find(({ row }) => row.search?.selectedTab === current?.search?.selectedTab) ??
    samePage[0];
  if (standIn) return { ...location, sections, current: standIn.row, group: standIn.group };
  if (!location.group) return { ...location, sections };
  const collapsed = rows.find(({ row }) => row.id === location.group?.id)?.row;
  // With the whole group hidden the page keeps its own row, so the trail still names it and the shell doesn't fall
  // back to highlighting the first row.
  return { ...location, sections, current: collapsed ?? current, group: undefined };
};

const productResources = new Set([
  "insights",
  "secret-sharing",
  "product-settings",
  "kmip-servers"
]);
const detailOwners: [RegExp, string][] = [
  [/\/(members|identities|groups|roles)\//, "access"],
  [/^\/cert-manager\/certificates\//, "inventory"],
  [/^\/cert-manager\/approvals\//, "requests"],
  [/^\/cert-manager\/ca\//, "authorities"],
  [/^\/cert-manager\/hsm-connectors\//, "hsm-connectors"]
];

const locate = (path: string, isSubOrganization: boolean): Omit<ShellLocation, "current"> => {
  const project = path.match(
    /^\/projects\/(secret-management|kms|agent-vault|infra-management)\/([^/]+)/
  );
  if (project && !productResources.has(project[2])) {
    const type = urlSlugToProjectType(project[1])!;
    const base = project[0];
    const projectId = project[2];
    if (project[1] === "kms")
      return { level: "kms", sections: kmsSections(base), product: type, projectId };
    const stack = project[1] === "infra-management" && path.match(/^(.+?\/stacks\/([^/]+))\//);
    if (stack)
      return {
        level: "infra-stack",
        sections: infraStackSections(stack[1]),
        product: type,
        projectId,
        stackId: stack[2],
        projectSections: infraSections(base)
      };
    if (project[1] === "infra-management")
      return { level: "infra", sections: infraSections(base), product: type, projectId };
    if (project[1] === "agent-vault")
      return { level: "agent-vault", sections: agentVaultSections(base), product: type, projectId };
    return { level: "project", sections: projectSections(base), product: type, projectId };
  }
  if (path.startsWith("/cert-manager")) {
    return { level: "pki", sections: pkiSections, product: urlSlugToProjectType("cert-manager")! };
  }
  if (path.startsWith("/secret-scanning")) {
    return {
      level: "scanning",
      sections: scanningSections,
      product: urlSlugToProjectType("secret-scanning")!
    };
  }
  if (/^\/pam(\/|$)/.test(path)) {
    return { level: "pam", sections: pamSections, product: urlSlugToProjectType("pam")! };
  }
  const product = urlSlugToProjectType(
    path.match(/^\/projects\/product-settings\/([^/]+)/)?.[1] ??
      path.match(/^\/projects\/([^/]+)/)?.[1] ??
      ""
  );
  if (product) {
    return { level: "product", sections: productSections(productOf(product)), product };
  }
  return { level: "org", sections: orgSections(isSubOrganization) };
};

export const resolveShellLocation = (
  path: string,
  selectedTab: string | undefined,
  isSubOrganization: boolean
): ShellLocation => {
  const at = locate(path, isSubOrganization);
  const rows = navRows(at.sections);
  const longest = rows
    .filter(({ row }) => path === row.path || path.startsWith(`${row.path}/`))
    .sort((a, b) => b.row.path.length - a.row.path.length)[0]?.row.path;
  const onPath = rows.filter(({ row }) => row.path === longest);
  const owner = rows.find(
    ({ row }) => row.id === detailOwners.find(([pattern]) => pattern.test(`${path}/`))?.[1]
  );
  const isTabView = onPath.every(({ row }) => row.search);
  const match =
    (isTabView && longest !== path && owner) ||
    onPath.find(({ row }) => row.search?.selectedTab === selectedTab) ||
    (isTabView && owner) ||
    onPath[0] ||
    owner;
  return { ...at, current: match?.row, group: match?.group };
};
