import { useState } from "react";
import { ShieldIcon, UsersIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
  Detail,
  DetailGroup,
  DetailLabel,
  DetailValue
} from "@app/components/v3";
import { useUser } from "@app/context";
import { useGrantPkiResourceAccess } from "@app/hooks/api/pkiResourceAccess/mutations";
import { useGetPkiResourceAccess } from "@app/hooks/api/pkiResourceAccess/queries";
import {
  PkiResourceMemberKind,
  PkiResourceRole,
  PkiResourceType
} from "@app/hooks/api/pkiResourceAccess/types";

import { PkiResourceAccessModal } from "./PkiResourceAccessModal";

type Props = {
  resourceType: PkiResourceType;
  resourceId: string;
  resourceName: string;
};

export const PkiResourceAccessCard = ({ resourceType, resourceId, resourceName }: Props) => {
  const { user } = useUser();
  const { data: summary, isPending } = useGetPkiResourceAccess({
    resourceType,
    resourceId
  });
  const grantAccess = useGrantPkiResourceAccess();
  const [isModalOpen, setIsModalOpen] = useState(false);

  if (isPending || !summary) return null;

  const { callerCapabilities: caps, grants } = summary;
  const canManage = caps.canManageAccess;

  let roleBadge = <Badge variant="neutral">Read</Badge>;
  if (caps.canDelete) {
    roleBadge = <Badge variant="info">Admin</Badge>;
  } else if (caps.canEdit) {
    roleBadge = <Badge variant="neutral">Operator</Badge>;
  }

  const membersSummary = grants.length === 0 ? "None" : `${grants.length} assigned`;

  const handleGetAdminAccess = async () => {
    if (!user?.id) return;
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
  };

  return (
    <>
      <Card className="w-full">
        <CardHeader className="border-b">
          <CardTitle>Access</CardTitle>
          <CardAction>
            <Button variant="outline" size="xs" onClick={() => setIsModalOpen(true)}>
              <UsersIcon />
              {canManage ? "Manage access" : "View access"}
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          <DetailGroup>
            <Detail>
              <DetailLabel>Your access</DetailLabel>
              <DetailValue>{roleBadge}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Members</DetailLabel>
              <DetailValue>{membersSummary}</DetailValue>
            </Detail>
            {caps.isImplicitAdmin && user?.id && (
              <div>
                <Button
                  variant="outline"
                  size="sm"
                  isPending={grantAccess.isPending}
                  isDisabled={grantAccess.isPending}
                  onClick={handleGetAdminAccess}
                >
                  <ShieldIcon />
                  Get admin access
                </Button>
              </div>
            )}
          </DetailGroup>
        </CardContent>
      </Card>
      <PkiResourceAccessModal
        isOpen={isModalOpen}
        onOpenChange={setIsModalOpen}
        resourceType={resourceType}
        resourceId={resourceId}
        resourceName={resourceName}
      />
    </>
  );
};
