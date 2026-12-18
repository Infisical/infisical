import { useEffect, useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@infisical/cipher/ui/card";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RadioGroup, RadioGroupItem } from "@infisical/cipher/ui/radio-group";
import { Text } from "@infisical/cipher/ui/text";
import { MailIcon } from "lucide-react";

import { AGENT_VAULT_PRODUCT_ROLE_OPTIONS, formatProjectRoleName } from "@app/helpers/roles";
import { AgentVaultMemberType } from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultProductActor,
  TAgentVaultProductMember
} from "@app/hooks/api/agentVault/types";
import { ProjectMembershipRole } from "@app/hooks/api/roles/types";

import { usePageSize } from "../../../components/use-page-size";
import { useV4Adapter } from "../../../data/adapters";
import { useDebounced } from "../../org/use-debounced";
import { failed, saved, toast } from "../../toast";

export const DEFAULT_PRODUCT_ROLE = ProjectMembershipRole.Member;

export const memberDisplayName = (member: TAgentVaultProductActor) => {
  if (member.type !== AgentVaultMemberType.User) return member.name;
  return (
    [member.firstName, member.lastName].filter(Boolean).join(" ") ||
    member.username ||
    member.email ||
    "Unknown"
  );
};

export const ProductRoleBadge = ({ role }: { role: string }) => (
  <Badge tone={role === ProjectMembershipRole.Admin ? "accent" : "soft"}>
    {formatProjectRoleName(role)}
  </Badge>
);

export const PendingInvitationBadge = () => (
  <Badge reason="Access begins once they accept their organization invitation." tone="info">
    <Icon icon={MailIcon} />
    Pending invitation
  </Badge>
);

export const ProductRoleField = ({
  value,
  onChange,
  idPrefix
}: {
  value: string;
  onChange: (role: string) => void;
  idPrefix: string;
}) => (
  <Field label="Product role" group>
    <RadioGroup value={value} onValueChange={onChange} aria-label="Product role">
      {AGENT_VAULT_PRODUCT_ROLE_OPTIONS.map((role) => (
        <RadioGroupItem
          key={role.value}
          id={`${idPrefix}-${role.value}`}
          value={role.value}
          label={role.label}
          description={role.description}
        />
      ))}
    </RadioGroup>
  </Field>
);

export const useMemberList = <T extends AgentVaultMemberType>(projectId: string, actorType: T) => {
  const av = useV4Adapter("agentVault");
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounced(search.trim());
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize("agentVaultAccessControlTable", 20);
  const list = av.useMembers(projectId, {
    actorType,
    search: debouncedSearch || undefined,
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const rows = list.data?.members ?? [];
  const totalCount = list.data?.totalCount ?? 0;

  useEffect(() => {
    if (!list.isPending && page > 1 && (page - 1) * perPage >= totalCount)
      setPage(Math.max(1, Math.ceil(totalCount / perPage)));
  }, [list.isPending, page, perPage, totalCount]);

  return {
    rows,
    isPending: list.isPending,
    error: list.error,
    search,
    searching: Boolean(debouncedSearch),
    setSearch: (value: string) => {
      setSearch(value);
      setPage(1);
    },
    pagination:
      !list.isPending && totalCount > 0 ? (
        <Pagination
          label="Pages"
          variant="compact"
          page={page}
          total={totalCount}
          pageSize={perPage}
          pageSizeOptions={[10, 20, 50, 100]}
          onPageChange={setPage}
          onPageSizeChange={(size) => {
            setPerPage(size);
            setPage(1);
          }}
        />
      ) : undefined
  };
};

export const ChangeRoleDialog = ({
  projectId,
  member,
  onOpenChange
}: {
  projectId: string;
  member?: TAgentVaultProductMember;
  onOpenChange: (open: boolean) => void;
}) => {
  const updateRole = useV4Adapter("agentVault").useUpdateMemberRoles(projectId);
  const [role, setRole] = useState<string>(DEFAULT_PRODUCT_ROLE);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (member) setRole(member.role);
  }, [member]);

  const submit = async () => {
    if (!member) return;
    setPending(true);
    try {
      const { members } = await updateRole.mutateAsync({
        userIds: member.type === AgentVaultMemberType.User ? [member.id] : undefined,
        groupIds: member.type === AgentVaultMemberType.Group ? [member.id] : undefined,
        machineIdentityIds:
          member.type === AgentVaultMemberType.MachineIdentity ? [member.id] : undefined,
        role
      });
      const name = memberDisplayName(member);
      if (members.length) saved(`${name} is now ${role === "admin" ? "an admin" : "a member"}`);
      else
        toast({
          title: "Role not changed",
          description: `${name} may have been removed from this project or already has that role.`
        });
      onOpenChange(false);
    } catch (error) {
      failed("Failed to update role", error);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={Boolean(member)} onOpenChange={onOpenChange}>
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>{`Change role for ${member ? memberDisplayName(member) : ""}`}</DialogTitle>
        </DialogHeader>
        <form
          id="change-product-role"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <ProductRoleField value={role} onChange={setRole} idPrefix="change-role" />
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="accent"
            type="submit"
            form="change-product-role"
            loading={pending}
            disabledReason={member && role === member.role ? "Already the current role" : undefined}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

// Prototype: on a person's or machine identity's page, their one Agent Vault role and the way to change it,
// in place of the generic roles table (Agent Vault has exactly one role per member, admin or member).
export const AgentVaultRoleCard = ({
  projectId,
  actorType,
  matches,
  selfReason
}: {
  projectId: string;
  actorType: AgentVaultMemberType.User | AgentVaultMemberType.MachineIdentity;
  matches: (member: TAgentVaultProductMember) => boolean;
  selfReason?: string;
}) => {
  const { data } = useV4Adapter("agentVault").useMembers(projectId, {
    actorType,
    limit: 100,
    offset: 0
  });
  const member = (data?.members as TAgentVaultProductMember[] | undefined)?.find(matches);
  const [editing, setEditing] = useState(false);
  return (
    <Card variant="framed">
      <CardHeader>
        <CardTitle>Role</CardTitle>
        <CardAction>
          <Button
            variant="outline"
            size="sm"
            disabledReason={selfReason ?? (member ? undefined : "Not a member of this project")}
            onClick={() => setEditing(true)}
          >
            Change role
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        {member ? <ProductRoleBadge role={member.role} /> : <Text muted>-</Text>}
      </CardContent>
      <ChangeRoleDialog
        projectId={projectId}
        member={editing ? member : undefined}
        onOpenChange={(open) => !open && setEditing(false)}
      />
    </Card>
  );
};
