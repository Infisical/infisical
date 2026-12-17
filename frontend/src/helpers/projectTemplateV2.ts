import { isAxiosError } from "axios";

import { ProjectType } from "@app/hooks/api/projects/types";
import {
  ProjectTemplateV2LinkStatus,
  type TProjectTemplateV2,
  type TProjectTemplateV2Input,
  type TProjectTemplateV2LinkedProject,
  type TProjectTemplateV2Section
} from "@app/hooks/api/projectTemplatesV2/types";
import { ProjectMembershipRole, type TProjectPermission } from "@app/hooks/api/roles/types";
import { slugSchema } from "@app/lib/schemas";

// Mirrors the built-in roles the backend lists for each project type.
export const platformTemplateRoles = (type: ProjectType): { slug: string; name: string }[] => [
  { slug: ProjectMembershipRole.Admin, name: "Admin" },
  { slug: ProjectMembershipRole.Member, name: "Developer" },
  ...(type === ProjectType.KMS
    ? [{ slug: ProjectMembershipRole.KmsCryptographicOperator, name: "Cryptographic Operator" }]
    : []),
  { slug: ProjectMembershipRole.Viewer, name: "Viewer" },
  { slug: ProjectMembershipRole.NoAccess, name: "No Access" }
];

// `key` identifies a row in the editor; `id` is the template item id, absent until the first save.
type TDraftItem = { key: string; id?: string };

export type TTemplateV2DraftEnvironment = TDraftItem & { name: string; slug: string };

export type TTemplateV2DraftRole = TDraftItem & {
  name: string;
  slug: string;
  permissions: TProjectPermission[];
};

// `missing` marks a user, group or identity that has left the organization; saving drops it.
export type TTemplateV2DraftUser = TDraftItem & {
  username: string;
  roles: string[];
  missing: boolean;
};

export type TTemplateV2DraftGroup = TDraftItem & {
  slug: string;
  name: string;
  roles: string[];
  missing: boolean;
};

export type TTemplateV2DraftIdentity = TDraftItem & {
  identityId?: string;
  name: string;
  roles: string[];
  missing: boolean;
};

export type TProjectTemplateV2Draft = {
  name: string;
  description: string;
  environments: TProjectTemplateV2Section<TTemplateV2DraftEnvironment>;
  roles: TProjectTemplateV2Section<TTemplateV2DraftRole>;
  users: TProjectTemplateV2Section<TTemplateV2DraftUser>;
  groups: TProjectTemplateV2Section<TTemplateV2DraftGroup>;
  identities: TProjectTemplateV2Section<TTemplateV2DraftIdentity>;
};

export type TTemplateV2SectionKey = Exclude<keyof TProjectTemplateV2Draft, "name" | "description">;

export type TSectionUpdate<K extends TTemplateV2SectionKey> =
  | TProjectTemplateV2Draft[K]
  | ((prev: TProjectTemplateV2Draft[K]) => TProjectTemplateV2Draft[K]);

export const newDraftKey = () => crypto.randomUUID();

export const templateV2ToDraft = (template: TProjectTemplateV2): TProjectTemplateV2Draft => {
  const { environments, accessControl } = template;
  return {
    name: template.name,
    description: template.description ?? "",
    environments: {
      strict: environments.strict,
      items: [...environments.items]
        .sort((a, b) => a.position - b.position)
        .map(({ id, name, slug }) => ({ key: id, id, name, slug }))
    },
    roles: {
      strict: accessControl.roles.strict,
      items: accessControl.roles.items.map((role) => ({ ...role, key: role.id }))
    },
    users: {
      strict: accessControl.users.strict,
      items: accessControl.users.items.map(({ id, username, roles }) => ({
        key: id,
        id,
        username: username ?? "",
        roles,
        missing: username === null
      }))
    },
    groups: {
      strict: accessControl.groups.strict,
      items: accessControl.groups.items.map(({ id, slug, name, roles }) => ({
        key: id,
        id,
        slug: slug ?? "",
        name: name ?? slug ?? "",
        roles,
        missing: slug === null
      }))
    },
    identities: {
      strict: accessControl.identities.strict,
      items: accessControl.identities.items.map(({ id, identityId, identityName, roles }) => ({
        key: id,
        id,
        identityId: identityId ?? undefined,
        name: identityName ?? "",
        roles,
        missing: identityName === null
      }))
    }
  };
};

export const EMPTY_TEMPLATE_V2_DRAFT: TProjectTemplateV2Draft = {
  name: "",
  description: "",
  environments: { strict: false, items: [] },
  roles: { strict: false, items: [] },
  users: { strict: false, items: [] },
  groups: { strict: false, items: [] },
  identities: { strict: false, items: [] }
};

export const draftToTemplateV2Input = (
  draft: TProjectTemplateV2Draft,
  { withEnvironments }: { withEnvironments: boolean }
): TProjectTemplateV2Input => ({
  environments: {
    strict: draft.environments.strict,
    items: withEnvironments
      ? draft.environments.items.map(({ id, name, slug }, index) => ({
          id,
          name: name.trim(),
          slug,
          position: index + 1
        }))
      : []
  },
  accessControl: {
    roles: {
      strict: draft.roles.strict,
      items: draft.roles.items.map(({ id, name, slug, permissions }) => ({
        id,
        name: name.trim(),
        slug,
        permissions
      }))
    },
    users: {
      strict: draft.users.strict,
      items: draft.users.items
        .filter((user) => !user.missing)
        .map(({ id, username, roles }) => ({ id, username, roles }))
    },
    groups: {
      strict: draft.groups.strict,
      items: draft.groups.items
        .filter((group) => !group.missing)
        .map(({ id, slug, roles }) => ({ id, slug, roles }))
    },
    identities: {
      strict: draft.identities.strict,
      items: draft.identities.items
        .filter((identity) => !identity.missing)
        .map(({ id, identityId, name, roles }) =>
          identityId ? { id, identityId, roles } : { id, identityName: name.trim(), roles }
        )
    }
  }
});

const TEMPLATE_V2_SECTIONS: TTemplateV2SectionKey[] = [
  "environments",
  "roles",
  "users",
  "groups",
  "identities"
];

const itemFingerprint = ({ key: _key, ...item }: TDraftItem & Record<string, unknown>) =>
  JSON.stringify(item);

// One change per added, removed or edited item, per toggled switch, and per edited detail field.
export const countTemplateV2Changes = (
  saved: TProjectTemplateV2Draft,
  draft: TProjectTemplateV2Draft
) => {
  let changes = 0;
  if (saved.name !== draft.name) changes += 1;
  if (saved.description !== draft.description) changes += 1;

  TEMPLATE_V2_SECTIONS.forEach((section) => {
    const savedSection = saved[section] as TProjectTemplateV2Section<TDraftItem>;
    const draftSection = draft[section] as TProjectTemplateV2Section<TDraftItem>;
    if (savedSection.strict !== draftSection.strict) changes += 1;

    const savedById = new Map(
      savedSection.items.map((item, index) => [item.id, { item, index }] as const)
    );
    const draftIds = new Set<string | undefined>();
    draftSection.items.forEach((item, index) => {
      const before = item.id ? savedById.get(item.id) : undefined;
      draftIds.add(item.id);
      if (!before) changes += 1;
      else if (
        itemFingerprint(before.item as TDraftItem & Record<string, unknown>) !==
          itemFingerprint(item as TDraftItem & Record<string, unknown>) ||
        (section === "environments" && before.index !== index)
      )
        changes += 1;
    });
    savedSection.items.forEach((item) => {
      if (!draftIds.has(item.id)) changes += 1;
    });
  });

  return changes;
};

export const isTemplateV2ConflictError = (error: unknown) =>
  isAxiosError(error) && error.response?.status === 409;

export const templateV2RoleOptions = (type: ProjectType, draft: TProjectTemplateV2Draft) => [
  ...platformTemplateRoles(type),
  ...draft.roles.items.map(({ slug, name }) => ({ slug, name }))
];

export const templateV2RoleUsage = (draft: TProjectTemplateV2Draft, slug: string) => {
  const count = (items: { roles: string[] }[]) =>
    items.filter((item) => item.roles.includes(slug)).length;
  return [
    [count(draft.users.items), "user"],
    [count(draft.groups.items), "group"],
    [count(draft.identities.items), "machine identity"]
  ]
    .filter(([n]) => Number(n) > 0)
    .map(([n, noun]) => {
      if (n === 1) return `1 ${noun}`;
      return noun === "machine identity" ? `${n} machine identities` : `${n} ${noun}s`;
    });
};

export const templateV2EnvironmentErrors = (
  environments: TTemplateV2DraftEnvironment[],
  row: TTemplateV2DraftEnvironment
) => {
  const duplicate = (field: "name" | "slug") =>
    environments.some(
      (other) =>
        other.key !== row.key &&
        other[field].trim().toLowerCase() === row[field].trim().toLowerCase()
    );
  let name: string | undefined;
  if (!row.name.trim()) name = "Name is required";
  else if (duplicate("name")) name = "Another environment has this name";
  let slug = slugSchema({ min: 1, max: 64 }).safeParse(row.slug).error?.issues[0]?.message;
  if (!slug && duplicate("slug")) slug = "Another environment has this slug";
  return { name, slug };
};

// Mirrors the backend's reserved role names and slugs, which hold even where no built-in role uses them.
const RESERVED_ROLE_NAMES = ["custom", "admin", "viewer", "member", "no access"];

// Returns why the role can't be saved into the draft as given, or undefined. `key` is the role being edited; leave it
// out for a new role.
export const templateV2RoleProblem = (
  type: ProjectType,
  draft: TProjectTemplateV2Draft,
  { key, name, slug }: { key?: string; name: string; slug: string }
): { field: "name" | "slug"; message: string } | undefined => {
  const role = key ? draft.roles.items.find((item) => item.key === key) : undefined;
  const others = draft.roles.items.filter((item) => item.key !== key);
  const platform = platformTemplateRoles(type);
  const normalizedName = name.trim().toLowerCase();

  if (
    platform.some((item) => item.slug === slug) ||
    (Object.values(ProjectMembershipRole) as string[]).includes(slug)
  )
    return { field: "slug", message: `"${slug}" is the slug of a built-in role` };
  if (others.some((item) => item.slug === slug))
    return { field: "slug", message: `Another role in this template uses the slug "${slug}"` };
  if (
    RESERVED_ROLE_NAMES.includes(normalizedName) ||
    platform.some((item) => item.name.toLowerCase() === normalizedName)
  )
    return { field: "name", message: `"${name.trim()}" is the name of a built-in role` };
  if (others.some((item) => item.name.trim().toLowerCase() === normalizedName))
    return { field: "name", message: `Another role in this template is named "${name.trim()}"` };
  if (role && role.slug !== slug) {
    const usage = templateV2RoleUsage(draft, role.slug);
    if (usage.length)
      return {
        field: "slug",
        message: `Can't change the slug of "${role.name}" while it's assigned to ${usage.join(", ")}`
      };
  }
  return undefined;
};

// The project template picker lists v1 templates by name and v2 templates by this value. v1 names are slugs, which
// can't contain the colon, so the two never collide.
const TEMPLATE_V2_OPTION_PREFIX = "v2:";

export const templateV2OptionValue = (templateId: string) =>
  `${TEMPLATE_V2_OPTION_PREFIX}${templateId}`;

export const parseProjectTemplateOption = (value: string) =>
  value.startsWith(TEMPLATE_V2_OPTION_PREFIX)
    ? { templateV2Id: value.slice(TEMPLATE_V2_OPTION_PREFIX.length) }
    : { template: value };

export enum TemplateV2SyncStatus {
  UpToDate = "up-to-date",
  Behind = "behind",
  Applying = "applying",
  Failed = "failed"
}

// How long this page keeps watching a project it started applying. The background run retries with backoff, so this
// covers a few attempts; after it the page shows whatever the project last reported.
export const TEMPLATE_V2_APPLY_WATCH_MS = 5 * 60_000;

// Each project this page started applying, with its row as of that moment. Compared by updatedAt rather than by
// clock, so a server clock that differs from the browser's doesn't matter.
export type TTemplateV2ApplyWatch = Record<string, { updatedAt: string; startedAt: number }>;

type TWatchedProject = Pick<TProjectTemplateV2LinkedProject, "projectId" | "status" | "updatedAt">;

// True while the background run hasn't picked the project up since this page started applying it.
const isAwaitingApply = (project: TWatchedProject, watch?: TTemplateV2ApplyWatch) => {
  const watched = watch?.[project.projectId];
  if (!watched) return false;
  return (
    Date.now() - watched.startedAt < TEMPLATE_V2_APPLY_WATCH_MS &&
    project.updatedAt === watched.updatedAt
  );
};

export const templateV2ApplyWatchFor = (projects: TWatchedProject[]): TTemplateV2ApplyWatch =>
  Object.fromEntries(
    projects.map((project) => [
      project.projectId,
      { updatedAt: project.updatedAt, startedAt: Date.now() }
    ])
  );

// Keep reading statuses while a watched project is queued or hasn't been picked up yet.
export const isTemplateV2ApplyInFlight = (
  projects: TWatchedProject[],
  watch: TTemplateV2ApplyWatch
) =>
  projects.some(
    (project) =>
      project.status === ProjectTemplateV2LinkStatus.Pending || isAwaitingApply(project, watch)
  );

export const templateV2SyncStatus = (
  project: TWatchedProject & Pick<TProjectTemplateV2LinkedProject, "appliedRevision">,
  revision: number,
  watch?: TTemplateV2ApplyWatch
): TemplateV2SyncStatus => {
  if (project.status === ProjectTemplateV2LinkStatus.Pending || isAwaitingApply(project, watch))
    return TemplateV2SyncStatus.Applying;
  if (
    project.status === ProjectTemplateV2LinkStatus.Failed ||
    project.status === ProjectTemplateV2LinkStatus.Skipped
  )
    return TemplateV2SyncStatus.Failed;
  return (project.appliedRevision ?? 0) < revision
    ? TemplateV2SyncStatus.Behind
    : TemplateV2SyncStatus.UpToDate;
};
