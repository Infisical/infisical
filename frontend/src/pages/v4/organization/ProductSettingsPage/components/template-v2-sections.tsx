import { type ReactNode, useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { MultiSelect, type MultiSelectOption } from "@infisical/cipher/ui/multi-select";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import slugify from "@sindresorhus/slugify";
import { WrenchIcon } from "lucide-react";

import {
  newDraftKey,
  platformTemplateRoles,
  type TProjectTemplateV2Draft,
  templateV2EnvironmentErrors,
  templateV2RoleProblem,
  type TTemplateV2DraftEnvironment,
  templateV2RoleOptions,
  templateV2RoleUsage
} from "@app/helpers/projectTemplateV2";
import type { ProjectType } from "@app/hooks/api/projects/types";
import { slugSchema } from "@app/lib/schemas";

import { useOrgId } from "../../../access/permissions";
import { failed } from "../../../access/toast";
import { RESTRICTED } from "../../../access/ui";
import { useV4Adapter } from "../../../data/adapters";
import { useGo } from "../../../links";
import { AddDialog, AddIdentityDialog, RolesField } from "./template-assignments";

import styles from "./product-settings.module.css";

export type SectionProps = {
  draft: TProjectTemplateV2Draft;
  projectType: ProjectType;
  canEdit: boolean;
  // Shown on disabled controls instead of the permission message, for a template nobody can edit.
  readOnlyReason?: string;
  // Set when the actor may edit but the plan doesn't include project templates: add buttons open the upgrade prompt.
  onUpgrade?: () => void;
  onChange: (draft: TProjectTemplateV2Draft) => void;
};

const SectionCard = ({
  title,
  description,
  action,
  children
}: {
  title: string;
  description?: string;
  action: ReactNode;
  children: ReactNode;
}) => (
  <SettingsCard title={title} description={description} action={action}>
    {children}
  </SettingsCard>
);

export const TemplateV2EnvironmentsCard = ({
  showErrors,
  ...props
}: SectionProps & { showErrors: boolean }) => {
  const { draft, canEdit, readOnlyReason, onUpgrade, onChange } = props;
  const blocked = readOnlyReason ?? RESTRICTED;
  const orgId = useOrgId();
  const { data: subscription } = useV4Adapter("productSettings").useSubscription(orgId);
  const [touchedSlugs, setTouchedSlugs] = useState<Set<string>>(new Set());
  const rows = draft.environments.items;
  const limit = subscription?.environmentLimit ?? 0;
  const limitReached = Boolean(limit) && rows.length >= limit;
  const setRows = (items: TTemplateV2DraftEnvironment[]) =>
    onChange({ ...draft, environments: { ...draft.environments, items } });
  const change = (key: string, patch: Partial<TTemplateV2DraftEnvironment>) =>
    setRows(rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  const columns: DataTableColumn<TTemplateV2DraftEnvironment>[] = [
    {
      id: "name",
      header: "Name",
      grow: true,
      render: (row) => (
        <Input
          size="sm"
          aria-label="Environment name"
          placeholder="Name"
          data-1p-ignore
          disabledReason={canEdit ? undefined : blocked}
          error={showErrors ? templateV2EnvironmentErrors(rows, row).name : undefined}
          value={row.name}
          onChange={(event) =>
            change(row.key, {
              name: event.target.value,
              ...(!row.id && !touchedSlugs.has(row.key)
                ? { slug: slugify(event.target.value, { lowercase: true }) }
                : {})
            })
          }
        />
      )
    },
    {
      id: "slug",
      header: "Slug",
      grow: true,
      render: (row) => (
        <Input
          size="sm"
          mono
          aria-label="Environment slug"
          placeholder="slug"
          data-1p-ignore
          disabledReason={canEdit ? undefined : blocked}
          error={showErrors ? templateV2EnvironmentErrors(rows, row).slug : undefined}
          value={row.slug}
          onChange={(event) => {
            setTouchedSlugs(new Set(touchedSlugs).add(row.key));
            change(row.key, { slug: event.target.value });
          }}
        />
      )
    }
  ];

  return (
    <SectionCard
      title="Environments"
      description="Environments created in every linked project."
      action={
        <Button
          variant="outline"
          icon="plus"
          disabledReason={
            onUpgrade
              ? undefined
              : (!canEdit && blocked) ||
                (limitReached
                  ? `Your plan allows ${limit} environments. Contact Infisical to raise the limit.`
                  : undefined)
          }
          onClick={
            onUpgrade ?? (() => setRows([...rows, { key: newDraftKey(), name: "", slug: "" }]))
          }
        >
          Add environment
        </Button>
      }
    >
      {rows.length ? (
        <DataTable
          label="Environments"
          rows={rows}
          columns={columns}
          getRowId={(row) => row.key}
          rowLabel={(row) => row.name || "New environment"}
          reorder={canEdit ? { onReorder: setRows } : undefined}
          rowActions={{
            menuDisabledReason: () => (canEdit ? undefined : blocked),
            renderMenu: (row) => (
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setRows(rows.filter((item) => item.key !== row.key))}
              >
                <Icon name="trash" />
                Remove environment
              </DropdownMenuItem>
            )
          }}
        />
      ) : (
        <EmptyState
          size="sm"
          icon="layout-grid"
          title="No environments yet"
          description="Add one, and every linked project gets it on the next apply."
        />
      )}
    </SectionCard>
  );
};

type RoleRow = { key: string; name: string; slug: string; platform: boolean };

const AddRoleDialog = ({
  draft,
  projectType,
  onOpenChange,
  onAdd
}: {
  draft: TProjectTemplateV2Draft;
  projectType: ProjectType;
  onOpenChange: (open: boolean) => void;
  onAdd: (role: { name: string; slug: string }) => void;
}) => {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  return (
    <AddDialog
      title="Add role"
      submitLabel="Add role"
      dirty={Boolean(name || slug)}
      validate={() => {
        let nameError = name.trim() ? undefined : "Name is required";
        let slugError = slugSchema({ min: 1, max: 64 }).safeParse(slug).error?.issues[0]?.message;
        const problem =
          !nameError && !slugError
            ? templateV2RoleProblem(projectType, draft, { name, slug })
            : undefined;
        if (problem?.field === "name") nameError = problem.message;
        if (problem?.field === "slug") slugError = problem.message;
        return { fields: { name: nameError, slug: slugError } };
      }}
      onOpenChange={onOpenChange}
      onSubmit={async () => onAdd({ name: name.trim(), slug })}
    >
      <Field label="Name" name="name">
        <Input
          placeholder="On-call"
          data-1p-ignore
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            if (!slugTouched) setSlug(slugify(event.target.value, { lowercase: true }));
          }}
        />
      </Field>
      <Field label="Slug" name="slug">
        <Input
          mono
          placeholder="on-call"
          data-1p-ignore
          value={slug}
          onChange={(event) => {
            setSlug(event.target.value);
            setSlugTouched(true);
          }}
        />
      </Field>
    </AddDialog>
  );
};

export const TemplateV2RolesCard = ({
  roleHref,
  ...props
}: SectionProps & { roleHref: (key: string) => string }) => {
  const { draft, projectType, canEdit, readOnlyReason, onUpgrade, onChange } = props;
  const blocked = readOnlyReason ?? RESTRICTED;
  const go = useGo();
  const [adding, setAdding] = useState(false);
  const rows: RoleRow[] = [
    ...platformTemplateRoles(projectType).map((role) => ({
      ...role,
      key: `platform:${role.slug}`,
      platform: true
    })),
    ...draft.roles.items.map(({ key, name, slug }) => ({ key, name, slug, platform: false }))
  ];

  const columns: DataTableColumn<RoleRow>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      text: (row) => row.name,
      render: (row) =>
        row.platform ? row.name : <RowLink link={go.link(roleHref(row.key))}>{row.name}</RowLink>
    },
    { id: "slug", header: "Slug", mono: true, grow: true, render: (row) => row.slug },
    {
      id: "source",
      header: "Source",
      width: 120,
      render: (row) => (
        <span className={styles.source}>
          <Icon
            icon={row.platform ? "server" : WrenchIcon}
            size="var(--cipher-size-icon-caption)"
          />
          {row.platform ? "Platform" : "Custom"}
        </span>
      )
    }
  ];

  return (
    <>
      <SectionCard
        title="Roles"
        description="Who can reach linked projects and what they can do."
        action={
          <Button
            variant="outline"
            icon="plus"
            disabledReason={canEdit || onUpgrade ? undefined : blocked}
            onClick={onUpgrade ?? (() => setAdding(true))}
          >
            Add role
          </Button>
        }
      >
        <DataTable
          label="Template roles"
          rows={rows}
          columns={columns}
          getRowId={(row) => row.key}
          rowLabel={(row) => row.name}
          rowActions={{
            menuDisabledReason: (row) =>
              row.platform ? "Platform roles can't be edited or deleted" : undefined,
            renderMenu: (row) => {
              const usage = templateV2RoleUsage(draft, row.slug);
              const reason =
                (!canEdit && blocked) ||
                (usage.length ? `Assigned to ${usage.join(", ")}` : undefined);
              return (
                <>
                  <DropdownMenuItem onSelect={() => go(roleHref(row.key))}>
                    <Icon name="pencil" />
                    Edit role
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    disabledReason={reason}
                    onSelect={() =>
                      onChange({
                        ...draft,
                        roles: {
                          ...draft.roles,
                          items: draft.roles.items.filter((role) => role.key !== row.key)
                        }
                      })
                    }
                  >
                    <Icon name="trash" />
                    Delete role
                  </DropdownMenuItem>
                </>
              );
            }
          }}
        />
      </SectionCard>
      {adding && (
        <AddRoleDialog
          draft={draft}
          projectType={projectType}
          onOpenChange={setAdding}
          onAdd={({ name, slug }) => {
            const key = newDraftKey();
            onChange({
              ...draft,
              roles: {
                ...draft.roles,
                items: [...draft.roles.items, { key, name, slug, permissions: [] }]
              }
            });
            go(roleHref(key));
          }}
        />
      )}
    </>
  );
};

type MemberRow = {
  key: string;
  name: string;
  secondary?: string;
  roles: string[];
  missing: boolean;
  managedBy?: string;
};

const withOrphans = (options: readonly MultiSelectOption[], roles: readonly string[]) => {
  const known = new Set(options.map((option) => option.value));
  return [
    ...options,
    ...roles.filter((slug) => !known.has(slug)).map((slug) => ({ value: slug, label: slug }))
  ];
};

const useRoleOptions = (projectType: ProjectType, draft: TProjectTemplateV2Draft) =>
  templateV2RoleOptions(projectType, draft).map(({ slug, name }) => ({ value: slug, label: name }));

const MembersTable = ({
  noun,
  rows,
  roleOptions,
  canEdit,
  readOnlyReason,
  emptyTitle,
  missingLabel,
  onRolesChange,
  onRemove
}: {
  noun: string;
  rows: MemberRow[];
  roleOptions: MultiSelectOption[];
  canEdit: boolean;
  readOnlyReason?: string;
  emptyTitle: string;
  // What happened to a member that no longer resolves: a user left, a group or identity was deleted.
  missingLabel: string;
  onRolesChange: (key: string, roles: string[]) => void;
  onRemove: (key: string) => void;
}) => {
  const blocked = readOnlyReason ?? RESTRICTED;
  const columns: DataTableColumn<MemberRow>[] = [
    {
      id: "name",
      header: noun,
      primary: true,
      grow: true,
      minWidth: 200,
      text: (row) => row.name,
      render: (row) => row.name,
      secondary: (row) => row.secondary
    },
    ...(rows.some((row) => row.managedBy || row.missing)
      ? [
          {
            id: "state",
            header: "Status",
            width: 180,
            render: (row: MemberRow) => {
              if (row.missing) return <Badge tone="warn">{missingLabel}</Badge>;
              return row.managedBy ? <Badge tone="soft">{row.managedBy}</Badge> : null;
            }
          }
        ]
      : []),
    {
      id: "roles",
      header: "Roles",
      width: 320,
      render: (row) => (
        <MultiSelect
          label={`Roles for ${row.name}`}
          size="sm"
          placeholder="Select roles..."
          disabled={!canEdit || row.missing}
          options={withOrphans(roleOptions, row.roles)}
          value={row.roles}
          onChange={(roles) => {
            if (!roles.length) {
              failed(`Each ${noun.toLowerCase()} needs at least one role`);
              return;
            }
            onRolesChange(row.key, roles);
          }}
        />
      )
    }
  ];
  return rows.length ? (
    <DataTable
      label={noun}
      rows={rows}
      columns={columns}
      getRowId={(row) => row.key}
      rowLabel={(row) => row.name}
      rowActions={{
        menuDisabledReason: () => (canEdit ? undefined : blocked),
        renderMenu: (row) => (
          <DropdownMenuItem variant="destructive" onSelect={() => onRemove(row.key)}>
            <Icon name="trash" />
            {`Remove ${noun.toLowerCase()}`}
          </DropdownMenuItem>
        )
      }}
    />
  ) : (
    <EmptyState size="sm" icon="users" title={emptyTitle} />
  );
};

const missingNote = (rows: { missing: boolean }[], whatHappened: string) =>
  rows.some((row) => row.missing) ? `${whatHappened} Saving the template removes them.` : undefined;

const patchSection = <K extends "users" | "groups" | "identities">(
  draft: TProjectTemplateV2Draft,
  section: K,
  items: TProjectTemplateV2Draft[K]["items"]
): TProjectTemplateV2Draft => ({ ...draft, [section]: { ...draft[section], items } });

export const TemplateV2UsersCard = (props: SectionProps) => {
  const { draft, projectType, canEdit, readOnlyReason, onUpgrade, onChange } = props;
  const blocked = readOnlyReason ?? RESTRICTED;
  const orgId = useOrgId();
  const { data: orgUsers = [] } = useV4Adapter("productSettings").useOrgUsers(orgId);
  const roleOptions = useRoleOptions(projectType, draft);
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [roles, setRoles] = useState<string[]>([]);
  const { items } = draft.users;
  const added = new Set(items.map((user) => user.username.toLowerCase()));
  const byUsername = new Map(orgUsers.map(({ user }) => [user.username.toLowerCase(), user]));
  const available = orgUsers
    .filter(({ user }) => user.username && !added.has(user.username.toLowerCase()))
    .map(({ user }) => ({
      value: user.username,
      label:
        user.firstName && user.lastName
          ? `${user.firstName} ${user.lastName}`
          : user.email || user.username,
      description: user.username
    }));
  return (
    <>
      <SectionCard
        title="Users"
        description={missingNote(items, "Some users have left the organization.")}
        action={
          <Button
            variant="outline"
            icon="plus"
            disabledReason={
              onUpgrade
                ? undefined
                : (!canEdit && blocked) || (available.length ? undefined : "No users left to add")
            }
            onClick={
              onUpgrade ??
              (() => {
                setSelected([]);
                setRoles([]);
                setAdding(true);
              })
            }
          >
            Add users
          </Button>
        }
      >
        <MembersTable
          noun="User"
          missingLabel="Left the organization"
          emptyTitle="No users. Users you add here join every linked project."
          rows={items.map((user) => {
            const known = byUsername.get(user.username.toLowerCase());
            const fullName =
              known?.firstName && known.lastName
                ? `${known.firstName} ${known.lastName}`
                : undefined;
            return {
              key: user.key,
              name: user.missing ? "Unknown user" : (fullName ?? user.username),
              secondary: fullName ? user.username : undefined,
              roles: user.roles,
              missing: user.missing
            };
          })}
          roleOptions={roleOptions}
          canEdit={canEdit}
          readOnlyReason={readOnlyReason}
          onRolesChange={(key, next) =>
            onChange(
              patchSection(
                draft,
                "users",
                items.map((user) => (user.key === key ? { ...user, roles: next } : user))
              )
            )
          }
          onRemove={(key) =>
            onChange(
              patchSection(
                draft,
                "users",
                items.filter((user) => user.key !== key)
              )
            )
          }
        />
      </SectionCard>
      {adding && (
        <AddDialog
          title="Add users to template"
          submitLabel="Add users"
          dirty={selected.length > 0 || roles.length > 0}
          validate={() => ({
            fields: {
              users: selected.length ? undefined : "Select at least one user",
              roles: roles.length ? undefined : "Select at least one role"
            }
          })}
          onOpenChange={setAdding}
          onSubmit={async () =>
            onChange(
              patchSection(draft, "users", [
                ...items,
                ...selected.map((username) => ({
                  key: newDraftKey(),
                  username,
                  roles,
                  missing: false
                }))
              ])
            )
          }
        >
          <Field label="Users" name="users">
            <MultiSelect
              label="Users"
              placeholder="Select one or more users..."
              options={available}
              value={selected}
              onChange={setSelected}
            />
          </Field>
          <RolesField options={roleOptions} value={roles} onChange={setRoles} />
        </AddDialog>
      )}
    </>
  );
};

export const TemplateV2GroupsCard = (props: SectionProps) => {
  const { draft, projectType, canEdit, readOnlyReason, onUpgrade, onChange } = props;
  const blocked = readOnlyReason ?? RESTRICTED;
  const orgId = useOrgId();
  const { data: orgGroups = [] } = useV4Adapter("productSettings").useOrgGroups(orgId);
  const roleOptions = useRoleOptions(projectType, draft);
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [roles, setRoles] = useState<string[]>([]);
  const { items } = draft.groups;
  const added = new Set(items.map((group) => group.slug));
  const available = orgGroups
    .filter((group) => !added.has(group.slug))
    .map((group) => ({ value: group.slug, label: group.name, description: group.slug }));
  return (
    <>
      <SectionCard
        title="Groups"
        description={missingNote(items, "Some groups have been deleted.")}
        action={
          <Button
            variant="outline"
            icon="plus"
            disabledReason={
              onUpgrade
                ? undefined
                : (!canEdit && blocked) || (available.length ? undefined : "No groups left to add")
            }
            onClick={
              onUpgrade ??
              (() => {
                setSelected([]);
                setRoles([]);
                setAdding(true);
              })
            }
          >
            Add groups
          </Button>
        }
      >
        <MembersTable
          noun="Group"
          missingLabel="Deleted"
          emptyTitle="No groups. Groups you add here join every linked project."
          rows={items.map((group) => ({
            key: group.key,
            name: group.missing ? "Unknown group" : group.name || group.slug,
            secondary: group.missing ? undefined : group.slug,
            roles: group.roles,
            missing: group.missing
          }))}
          roleOptions={roleOptions}
          canEdit={canEdit}
          readOnlyReason={readOnlyReason}
          onRolesChange={(key, next) =>
            onChange(
              patchSection(
                draft,
                "groups",
                items.map((group) => (group.key === key ? { ...group, roles: next } : group))
              )
            )
          }
          onRemove={(key) =>
            onChange(
              patchSection(
                draft,
                "groups",
                items.filter((group) => group.key !== key)
              )
            )
          }
        />
      </SectionCard>
      {adding && (
        <AddDialog
          title="Add groups to template"
          submitLabel="Add groups"
          dirty={selected.length > 0 || roles.length > 0}
          validate={() => ({
            fields: {
              groups: selected.length ? undefined : "Select at least one group",
              roles: roles.length ? undefined : "Select at least one role"
            }
          })}
          onOpenChange={setAdding}
          onSubmit={async () =>
            onChange(
              patchSection(draft, "groups", [
                ...items,
                ...selected.map((slug) => ({
                  key: newDraftKey(),
                  slug,
                  name: orgGroups.find((group) => group.slug === slug)?.name ?? slug,
                  roles,
                  missing: false
                }))
              ])
            )
          }
        >
          <Field label="Groups" name="groups">
            <MultiSelect
              label="Groups"
              placeholder="Select one or more groups..."
              options={available}
              value={selected}
              onChange={setSelected}
            />
          </Field>
          <RolesField options={roleOptions} value={roles} onChange={setRoles} />
        </AddDialog>
      )}
    </>
  );
};

export const TemplateV2IdentitiesCard = (props: SectionProps) => {
  const { draft, projectType, canEdit, readOnlyReason, onUpgrade, onChange } = props;
  const blocked = readOnlyReason ?? RESTRICTED;
  const roleOptions = useRoleOptions(projectType, draft);
  const [adding, setAdding] = useState(false);
  const { items } = draft.identities;
  return (
    <>
      <SectionCard
        title="Machine identities"
        description={missingNote(items, "Some machine identities have been deleted.")}
        action={
          <Button
            variant="outline"
            icon="plus"
            disabledReason={canEdit || onUpgrade ? undefined : blocked}
            onClick={onUpgrade ?? (() => setAdding(true))}
          >
            Add machine identity
          </Button>
        }
      >
        <MembersTable
          noun="Identity"
          missingLabel="Deleted"
          emptyTitle="No machine identities. Identities you add here get access to every linked project."
          rows={items.map((identity) => ({
            key: identity.key,
            name: identity.missing ? "Unknown identity" : identity.name,
            roles: identity.roles,
            missing: identity.missing,
            managedBy: identity.identityId ? "Organization" : "Project"
          }))}
          roleOptions={roleOptions}
          canEdit={canEdit}
          readOnlyReason={readOnlyReason}
          onRolesChange={(key, next) =>
            onChange(
              patchSection(
                draft,
                "identities",
                items.map((identity) =>
                  identity.key === key ? { ...identity, roles: next } : identity
                )
              )
            )
          }
          onRemove={(key) =>
            onChange(
              patchSection(
                draft,
                "identities",
                items.filter((identity) => identity.key !== key)
              )
            )
          }
        />
      </SectionCard>
      {adding && (
        <AddIdentityDialog
          roleOptions={roleOptions}
          takenIds={
            new Set(items.flatMap((identity) => (identity.identityId ? [identity.identityId] : [])))
          }
          takenNames={
            new Set(
              items.flatMap((identity) =>
                identity.identityId ? [] : [identity.name.toLowerCase()]
              )
            )
          }
          onOpenChange={setAdding}
          onAdd={async (entry, roles) => {
            onChange(
              patchSection(draft, "identities", [
                ...items,
                {
                  key: newDraftKey(),
                  identityId: entry.kind === "org" ? entry.id : undefined,
                  name: entry.name,
                  roles,
                  missing: false
                }
              ])
            );
          }}
        />
      )}
    </>
  );
};
