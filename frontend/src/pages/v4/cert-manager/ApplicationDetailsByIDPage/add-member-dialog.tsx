import { useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Stack } from "@infisical/cipher/ui/layout";
import { Tabs } from "@infisical/cipher/ui/tabs";

import type {
  TPkiApplicationMember,
  TPkiApplicationMemberKind
} from "@app/hooks/api/pkiApplications/types";
import { GROUP_IDENTITIES_PARTIAL_WARNING } from "@app/hooks/api/pkiResourceAccess/gates";
import {
  type PickerListKind,
  pickerOptions,
  pickerWarning,
  resolvePickerList
} from "@app/hooks/api/pkiResourceAccess/pickerList";

import { failed, saved, toast } from "../../access/toast";
import { RoleSelect } from "../../components/role-select";
import { useV4Adapter } from "../../data/adapters";
import { APP_ROLES } from "./shared";

const kinds: {
  value: TPkiApplicationMemberKind;
  label: string;
  empty: string;
  noMatch: string;
}[] = [
  {
    value: "user",
    label: "Users",
    empty: "No users left to add. Grant users access from Access Control first.",
    noMatch: "No matching users"
  },
  {
    value: "identity",
    label: "Machine identities",
    empty: "No machine identities left to add. Grant them access from Access Control first.",
    noMatch: "No matching machine identities"
  },
  {
    value: "group",
    label: "Groups",
    empty: "No groups left to add. Grant groups access from Access Control first.",
    noMatch: "No matching groups"
  }
];

const memberKey = (member: TPkiApplicationMember) => {
  if (member.actorUserId) return `user:${member.actorUserId}`;
  if (member.actorIdentityId) return `identity:${member.actorIdentityId}`;
  if (member.actorGroupId) return `group:${member.actorGroupId}`;
  return "";
};

export const AddMemberDialog = ({
  projectId,
  applicationId,
  existingMembers,
  onClose
}: {
  projectId: string;
  applicationId: string;
  existingMembers: TPkiApplicationMember[];
  onClose: () => void;
}) => {
  const adapter = useV4Adapter("pkiApplications");
  const candidates = adapter.useMemberCandidates(projectId, true);
  const addMember = adapter.useAddMember();
  const addUsers = adapter.useAddUserMembers();
  const [kind, setKind] = useState<TPkiApplicationMemberKind>("user");
  const [selected, setSelected] = useState<string[]>([]);
  const [role, setRole] = useState("operator");
  const [pending, setPending] = useState(false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: selected.length > 0 || role !== "operator",
    onDiscard: onClose
  });

  const taken = new Set(existingMembers.map(memberKey));
  const pool = {
    user: candidates.users,
    identity: candidates.identities,
    group: candidates.groups
  }[kind];
  const current = kinds.find((entry) => entry.value === kind) ?? kinds[0];
  const candidateState = resolvePickerList(
    [pool],
    () => {
      const all = pool.data ?? [];
      return { all, usable: all.filter((option) => !taken.has(`${kind}:${option.value}`)) };
    },
    kind === "identity"
      ? {
          partial: {
            sources: candidates.identityGroupMembers,
            warning: GROUP_IDENTITIES_PARTIAL_WARNING
          }
        }
      : undefined
  );
  const options = pickerOptions(candidateState);
  const emptyText: Record<PickerListKind, string> = {
    "load-failed": `Could not load ${current.label.toLowerCase()}. Try again in a moment.`,
    loading: "Loading",
    "none-exist": current.empty,
    "none-usable": current.empty,
    ok: current.noMatch
  };

  const submit = async () => {
    if (!selected.length) return;
    setPending(true);
    try {
      if (kind === "user") {
        const result = await addUsers.mutateAsync({
          applicationId,
          userIds: selected,
          emails: [],
          role
        });
        if (result.unresolved.length) {
          const names = result.unresolved.map(
            (id) => options.find((option) => option.value === id)?.label ?? id
          );
          toast({
            tone: "bad",
            title: `Couldn't add ${names.join(", ")}`,
            description: "Grant them access from Access Control, then try again.",
            duration: Infinity
          });
        }
      } else {
        await selected.reduce<Promise<unknown>>(
          (previous, memberId) =>
            previous.then(() => addMember.mutateAsync({ applicationId, kind, memberId, role })),
          Promise.resolve()
        );
      }
      saved(selected.length === 1 ? "Member added" : "Members added");
      onClose();
    } catch (error) {
      failed("Failed to add members", error);
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <Dialog open onOpenChange={(open) => !open && requestDiscard()}>
        <DialogContent pending={pending}>
          <DialogHeader>
            <DialogTitle>Add members</DialogTitle>
            <DialogDescription>
              Only users, machine identities and groups that already have access to Certificate
              Manager can be added.
            </DialogDescription>
          </DialogHeader>
          <form
            id="add-application-members"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <Stack gap={16}>
              <Tabs
                variant="segmented"
                width="full"
                label="Member type"
                value={kind}
                tabs={kinds.map(({ value, label }) => ({ value, label }))}
                onValueChange={(next) => {
                  setKind(next as TPkiApplicationMemberKind);
                  setSelected([]);
                }}
              />
              <Field
                label={current.label}
                description={pickerWarning(candidateState)}
                error={
                  candidateState.kind === "load-failed" ? emptyText[candidateState.kind] : undefined
                }
              >
                <Combobox
                  multiple
                  label={current.label}
                  placeholder={`Select ${current.label.toLowerCase()}`}
                  loading={candidateState.kind === "loading"}
                  invalid={candidateState.kind === "load-failed"}
                  emptyText={emptyText[candidateState.kind]}
                  noMatchText={current.noMatch}
                  options={options}
                  value={selected}
                  onValueChange={setSelected}
                />
              </Field>
              <Field label="Role">
                <RoleSelect label="Role" options={APP_ROLES} value={role} onChange={setRole} />
              </Field>
            </Stack>
          </form>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={requestDiscard}
              disabledReason={pending ? "Wait for the members to be added" : undefined}
            >
              Cancel
            </Button>
            <Button
              variant="accent"
              type="submit"
              form="add-application-members"
              loading={pending}
              disabledReason={
                selected.length ? undefined : `Select ${current.label.toLowerCase()} to add`
              }
            >
              {selected.length > 1 ? `Add ${selected.length} members` : "Add member"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        description="Your pending member selection will be lost."
      />
    </>
  );
};
