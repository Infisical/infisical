import { createNotification } from "@app/components/notifications";
import { Badge, Button } from "@app/components/v3";
import { useUser } from "@app/context";
import { useGrantPkiResourceAccess } from "@app/hooks/api/pkiResourceAccess/mutations";
import {
  PkiResourceMemberKind,
  PkiResourceRole,
  PkiResourceType
} from "@app/hooks/api/pkiResourceAccess/types";

type Props = {
  resourceType: PkiResourceType;
  resourceId: string;
  role?: PkiResourceRole;
  isProjectAdmin: boolean;
  isLoading?: boolean;
};

export const PkiResourceRoleBadge = ({
  resourceType,
  resourceId,
  role,
  isProjectAdmin,
  isLoading
}: Props) => {
  const { user } = useUser();
  const grantAccess = useGrantPkiResourceAccess();

  if (isLoading) {
    return <span className="text-muted">—</span>;
  }

  if (role === PkiResourceRole.Admin) {
    return <Badge variant="info">Admin</Badge>;
  }

  if (role === PkiResourceRole.Operator) {
    return <Badge variant="neutral">Operator</Badge>;
  }

  if (isProjectAdmin && user?.id) {
    return (
      <Button
        size="xs"
        variant="outline"
        isPending={grantAccess.isPending}
        isDisabled={grantAccess.isPending}
        onClick={async (e) => {
          e.stopPropagation();
          try {
            await grantAccess.mutateAsync({
              resourceType,
              resourceId,
              actorType: PkiResourceMemberKind.User,
              actorId: user.id,
              role: PkiResourceRole.Admin
            });
            createNotification({ type: "success", text: "Admin access granted" });
          } catch (err) {
            createNotification({
              type: "error",
              text: err instanceof Error ? err.message : "Could not grant admin access"
            });
          }
        }}
      >
        Get admin access
      </Button>
    );
  }

  return <Badge variant="neutral">Read</Badge>;
};
