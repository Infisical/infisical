import { useId, useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { HardDriveIcon, UserIcon, UsersIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Button,
  ButtonGroup,
  Combobox,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DiscardChangesAlertDialog,
  Field,
  FieldLabel
} from "@app/components/v3";
import { useProject } from "@app/context";
import {
  TPkiApplicationMember,
  useAddPkiApplicationMember,
  useAddPkiApplicationUserMembers
} from "@app/hooks/api/pkiApplications";
import { GROUP_IDENTITIES_PARTIAL_WARNING } from "@app/hooks/api/pkiResourceAccess/gates";
import {
  fetchAllGroupIdentities,
  groupIdentitiesQueryKey
} from "@app/hooks/api/pkiResourceAccess/groupIdentities";
import {
  pickerOptions,
  type PickerListState,
  pickerWarning,
  resolvePickerList
} from "@app/hooks/api/pkiResourceAccess/pickerList";
import { useListProjectIdentityMemberships } from "@app/hooks/api/projectIdentityMembership";
import { useGetWorkspaceUsers, useListWorkspaceGroups } from "@app/hooks/api/projects/queries";
import { ProjectType } from "@app/hooks/api/projects/types";
import { useDiscardChangesGuard } from "@app/hooks/useDiscardChangesGuard";

type ActorType = "user" | "identity" | "group";

type Props = {
  applicationId: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  existingMembers: TPkiApplicationMember[];
};

type Option = { value: string; label: string };

type AppRoleOption = { slug: string; name: string; description?: string };

const APP_ROLES: AppRoleOption[] = [
  {
    slug: "admin",
    name: "Admin",
    description: "Manage members, profiles, and approval policies for this application."
  },
  {
    slug: "operator",
    name: "Operator",
    description: "Issue certificates and submit approval requests for this application."
  },
  {
    slug: "auditor",
    name: "Auditor",
    description: "View certificates, members, and activity on this application."
  }
];

const runSequential = async <T,>(items: T[], fn: (item: T) => Promise<void>): Promise<void> => {
  await items.reduce<Promise<void>>(async (prev, item) => {
    await prev;
    await fn(item);
  }, Promise.resolve());
};

const NoUserOptions = () => (
  <p>
    No matching members. Grant users access from the Access Control page, then return here to attach
    them to this Application.
  </p>
);

const NoIdentityOptions = () => (
  <p>
    No matching identities. Grant machine identities access from the Access Control page, then
    return here to attach them to this Application.
  </p>
);

const NoGroupOptions = () => (
  <p>
    No matching groups. Grant groups access from the Access Control page, then return here to attach
    them to this Application.
  </p>
);

export const AddApplicationMemberModal = ({
  applicationId,
  isOpen,
  onOpenChange,
  existingMembers
}: Props) => {
  const memberSelectId = useId();
  const roleSelectId = useId();
  const { currentProject } = useProject();
  const projectId = currentProject?.id ?? "";

  const [type, setType] = useState<ActorType>("user");
  const [selectedUsers, setSelectedUsers] = useState<Option[]>([]);
  const [selectedIdentities, setSelectedIdentities] = useState<Option[]>([]);
  const [selectedGroups, setSelectedGroups] = useState<Option[]>([]);
  const [role, setRole] = useState("operator");
  const [submitting, setSubmitting] = useState(false);

  // includeGroupMembers so users who only have project access via a group still appear.
  const usersQuery = useGetWorkspaceUsers(projectId, true);
  const identitiesQuery = useListProjectIdentityMemberships({
    projectId,
    projectType: ProjectType.CertificateManager,
    limit: 1000
  });
  const groupsQuery = useListWorkspaceGroups(projectId, ProjectType.CertificateManager);

  const projectGroups = groupsQuery.data ?? [];
  const groupIdentityQueries = useQueries({
    queries: projectGroups.map((gm) => ({
      queryKey: groupIdentitiesQueryKey(gm.group.id),
      enabled: isOpen,
      queryFn: () => fetchAllGroupIdentities(gm.group.id)
    }))
  });

  const addMember = useAddPkiApplicationMember();
  const addUserMembers = useAddPkiApplicationUserMembers();

  const taken = useMemo(() => {
    const set = new Set<string>();
    existingMembers.forEach((m) => {
      if (m.actorUserId) set.add(`user:${m.actorUserId}`);
      if (m.actorIdentityId) set.add(`identity:${m.actorIdentityId}`);
      if (m.actorGroupId) set.add(`group:${m.actorGroupId}`);
    });
    return set;
  }, [existingMembers]);

  const candidateState: PickerListState<Option> = useMemo(() => {
    const notTaken = (all: Option[]) => ({
      all,
      usable: all.filter((option) => !taken.has(`${type}:${option.value}`))
    });

    if (type === "user") {
      return resolvePickerList([usersQuery], () =>
        notTaken(
          (usersQuery.data ?? []).map((u) => ({
            value: u.user.id,
            label:
              [u.user.firstName, u.user.lastName].filter(Boolean).join(" ").trim() ||
              u.user.username ||
              u.user.email ||
              u.user.id
          }))
        )
      );
    }

    if (type === "identity") {
      return resolvePickerList(
        [identitiesQuery],
        () => {
          const byId = new Map<string, Option>();
          (identitiesQuery.data?.identityMemberships ?? []).forEach((im) => {
            byId.set(im.identity.id, { value: im.identity.id, label: im.identity.name });
          });
          groupIdentityQueries
            .flatMap((q) => q.data ?? [])
            .forEach((i) => {
              if (!byId.has(i.id)) byId.set(i.id, { value: i.id, label: i.name });
            });
          return notTaken(Array.from(byId.values()));
        },
        {
          partial: {
            sources: [groupsQuery, ...groupIdentityQueries],
            warning: GROUP_IDENTITIES_PARTIAL_WARNING
          }
        }
      );
    }

    return resolvePickerList([groupsQuery], () =>
      notTaken((groupsQuery.data ?? []).map((gm) => ({ value: gm.group.id, label: gm.group.name })))
    );
  }, [type, usersQuery, identitiesQuery, groupsQuery, groupIdentityQueries, taken]);
  const candidateOptions = pickerOptions(candidateState);
  const candidateWarning = pickerWarning(candidateState);
  const loadFailedText = `Could not load ${
    { user: "users", identity: "machine identities", group: "groups" }[type]
  }. Try again in a moment.`;

  const reset = () => {
    setType("user");
    setSelectedUsers([]);
    setSelectedIdentities([]);
    setSelectedGroups([]);
    setRole("operator");
  };

  const handleTypeChange = (next: ActorType) => {
    if (next === type) return;
    setSelectedUsers([]);
    setSelectedIdentities([]);
    setSelectedGroups([]);
    setType(next);
  };

  const handleClose = (open: boolean) => {
    if (!open) reset();
    onOpenChange(open);
  };

  const submitUsers = async () => {
    if (selectedUsers.length === 0) return;
    const userIds = selectedUsers.map((u) => u.value);

    const result = await addUserMembers.mutateAsync({
      applicationId,
      userIds,
      emails: [],
      role
    });

    if (result.unresolved.length > 0) {
      const labelById = new Map(selectedUsers.map((u) => [u.value, u.label]));
      const names = result.unresolved.map((id) => labelById.get(id) ?? id);
      createNotification({
        type: "warning",
        text: `Couldn't add ${names.length === 1 ? "this user" : "these users"}: ${names.join(", ")}. Grant them access from the Access Control page and try again.`
      });
    }
  };

  const submitIdentities = async () => {
    if (selectedIdentities.length === 0) return;
    await runSequential(selectedIdentities, async (item) => {
      await addMember.mutateAsync({ applicationId, kind: "identity", memberId: item.value, role });
    });
  };

  const submitGroups = async () => {
    if (selectedGroups.length === 0) return;
    await runSequential(selectedGroups, async (item) => {
      await addMember.mutateAsync({ applicationId, kind: "group", memberId: item.value, role });
    });
  };

  const handleSubmit = async () => {
    setSubmitting(true);
    try {
      if (type === "user") await submitUsers();
      if (type === "identity") await submitIdentities();
      if (type === "group") await submitGroups();
      createNotification({ type: "success", text: "Members added" });
      handleClose(false);
    } catch (err) {
      createNotification({
        type: "error",
        text: err instanceof Error ? err.message : "Failed to add members"
      });
    } finally {
      setSubmitting(false);
    }
  };

  const TYPE_OPTIONS: { value: ActorType; label: string; icon: typeof UserIcon }[] = [
    { value: "user", label: "Users", icon: UserIcon },
    { value: "identity", label: "Machine Identities", icon: HardDriveIcon },
    { value: "group", label: "Groups", icon: UsersIcon }
  ];

  const selectedByType: Record<ActorType, number> = {
    user: selectedUsers.length,
    identity: selectedIdentities.length,
    group: selectedGroups.length
  };
  const selectedCount = selectedByType[type];
  const { requestDiscard, confirmDiscard, isDiscardDialogOpen, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({
      isDirty: selectedCount > 0 || role !== "operator",
      onDiscard: () => handleClose(false)
    });

  return (
    <>
      <Dialog
        open={isOpen}
        onOpenChange={(open) => {
          if (open) handleClose(true);
          else requestDiscard();
        }}
      >
        <DialogContent isPending={submitting}>
          <DialogHeader>
            <DialogTitle>Add Member</DialogTitle>
            <DialogDescription>
              Grant access to this Application. Select existing members, identities, or groups to
              attach. New members must first be granted access from the Access Control page.
            </DialogDescription>
          </DialogHeader>

          <form
            className="flex min-h-0 flex-1 flex-col gap-6"
            onSubmit={(event) => {
              event.preventDefault();
              if (selectedCount > 0 && !submitting) handleSubmit();
            }}
          >
            <DialogBody>
              <fieldset disabled={submitting} className="min-w-0 space-y-4">
                <ButtonGroup className="w-full">
                  {TYPE_OPTIONS.map((opt) => {
                    const Icon = opt.icon;
                    const active = type === opt.value;
                    return (
                      <Button
                        key={opt.value}
                        type="button"
                        variant={active ? "project" : "outline"}
                        size="sm"
                        className="flex-1"
                        onClick={() => handleTypeChange(opt.value)}
                        aria-pressed={active}
                      >
                        <Icon />
                        {opt.label}
                      </Button>
                    );
                  })}
                </ButtonGroup>

                {type === "user" && (
                  <Field>
                    <FieldLabel htmlFor={memberSelectId}>Users</FieldLabel>
                    <Combobox
                      id={memberSelectId}
                      multiple
                      isLoading={candidateState.kind === "loading"}
                      isError={candidateState.kind === "load-failed"}
                      options={candidateOptions}
                      value={selectedUsers}
                      onValueChange={setSelectedUsers}
                      getOptionValue={(option) => option.value}
                      getOptionLabel={(option) => option.label}
                      placeholder="Select existing members…"
                      emptyMessage={
                        candidateState.kind === "load-failed" ? loadFailedText : <NoUserOptions />
                      }
                    />
                  </Field>
                )}

                {type === "identity" && (
                  <Field>
                    <FieldLabel htmlFor={memberSelectId}>Machine Identities</FieldLabel>
                    <Combobox
                      id={memberSelectId}
                      multiple
                      isLoading={candidateState.kind === "loading"}
                      isError={candidateState.kind === "load-failed"}
                      options={candidateOptions}
                      value={selectedIdentities}
                      onValueChange={setSelectedIdentities}
                      getOptionValue={(option) => option.value}
                      getOptionLabel={(option) => option.label}
                      placeholder="Select existing identities…"
                      emptyMessage={
                        candidateState.kind === "load-failed" ? (
                          loadFailedText
                        ) : (
                          <NoIdentityOptions />
                        )
                      }
                    />
                  </Field>
                )}

                {type === "group" && (
                  <Field>
                    <FieldLabel htmlFor={memberSelectId}>Groups</FieldLabel>
                    <Combobox
                      id={memberSelectId}
                      multiple
                      isLoading={candidateState.kind === "loading"}
                      isError={candidateState.kind === "load-failed"}
                      options={candidateOptions}
                      value={selectedGroups}
                      onValueChange={setSelectedGroups}
                      getOptionValue={(option) => option.value}
                      getOptionLabel={(option) => option.label}
                      placeholder="Select groups…"
                      emptyMessage={
                        candidateState.kind === "load-failed" ? loadFailedText : <NoGroupOptions />
                      }
                    />
                  </Field>
                )}

                {candidateState.kind === "load-failed" && (
                  <p className="-mt-2 text-xs text-danger">{loadFailedText}</p>
                )}
                {candidateWarning && (
                  <p className="-mt-2 text-xs text-warning">{candidateWarning}</p>
                )}

                <Field>
                  <FieldLabel htmlFor={roleSelectId}>Role</FieldLabel>
                  <Combobox
                    id={roleSelectId}
                    options={APP_ROLES}
                    value={APP_ROLES.find((r) => r.slug === role) ?? null}
                    onValueChange={(next) => setRole(next.slug)}
                    getOptionValue={(option) => option.slug}
                    getOptionLabel={(option) => option.name}
                    renderOption={(option) => (
                      <div className="flex flex-col gap-1">
                        <span>{option.name}</span>
                        <span className="text-xs text-muted">{option.description}</span>
                      </div>
                    )}
                    isClearable={false}
                  />
                </Field>
              </fieldset>
            </DialogBody>

            <DialogFooter>
              <Button variant="ghost" isDisabled={submitting} onClick={requestDiscard}>
                Cancel
              </Button>
              <Button
                variant="project"
                isDisabled={selectedCount === 0 || submitting}
                isPending={submitting}
                type="submit"
              >
                Add Member{selectedCount > 1 ? "s" : ""}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Member Changes?"
        description="Your pending member selection will be lost."
      />
    </>
  );
};
