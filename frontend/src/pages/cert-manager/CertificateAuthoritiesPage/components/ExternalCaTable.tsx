import { useState } from "react";
import {
  BanIcon,
  MoreHorizontalIcon,
  PencilIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  Trash2Icon,
  UsersIcon
} from "lucide-react";
import { twMerge } from "tailwind-merge";

import { createNotification } from "@app/components/notifications";
import {
  Badge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@app/components/v3";
import { CaStatus, CaType, useListExternalCasByProjectId, useUpdateCa } from "@app/hooks/api";
import {
  caStatusToNameMap,
  EXTERNAL_CA_TYPE_NAME_MAP,
  getCaStatusBadgeVariant
} from "@app/hooks/api/ca/constants";
import { PkiResourceRole, PkiResourceType } from "@app/hooks/api/pkiResourceAccess/types";
import { UsePopUpState } from "@app/hooks/usePopUp";

import { BlockedActionTooltip } from "../../CertificatesPage/components/BlockedActionTooltip";
import {
  PkiResourceAccessModal,
  PkiResourceRoleBadge,
  usePkiRowGates
} from "../../components/PkiResourceAccess";
import { DeleteCaMenuItem } from "./DeleteCaMenuItem";

type Props = {
  handlePopUpOpen: (
    popUpName: keyof UsePopUpState<["ca", "deleteCa", "caStatus"]>,
    data?: {
      caId?: string;
      name?: string;
      type?: CaType;
      status?: CaStatus;
    }
  ) => void;
};

export const ExternalCaTable = ({ handlePopUpOpen }: Props) => {
  const { data, isPending } = useListExternalCasByProjectId();
  const { mutateAsync: updateCa } = useUpdateCa();
  const gates = usePkiRowGates(PkiResourceType.CertificateAuthority);
  const [accessCa, setAccessCa] = useState<{ id: string; name: string; type: CaType } | null>(null);

  const toggleDeleteProtection = async (id: string, type: CaType, hasDeleteProtection: boolean) => {
    await updateCa({ id, type, hasDeleteProtection });
    createNotification({
      text: `Delete protection ${hasDeleteProtection ? "enabled" : "disabled"}`,
      type: "success"
    });
  };

  if (isPending) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  }

  if (!data || data.length === 0) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyTitle>No existing external certificate authorities</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Type</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Access</TableHead>
            <TableHead className="w-5" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.map((ca) => {
            const editReason = gates.editReason(ca.id);
            const deleteReason = gates.deleteReason(ca.id);
            const canManageAccess =
              gates.role(ca.id) === PkiResourceRole.Admin || gates.isProjectAdmin;

            return (
              <TableRow
                className={twMerge(Boolean(editReason) && "cursor-not-allowed")}
                key={`ca-${ca.id}`}
                onClick={() =>
                  !editReason &&
                  handlePopUpOpen("ca", {
                    caId: ca.id,
                    name: ca.name,
                    type: ca.type
                  })
                }
              >
                <TableCell>{ca.name}</TableCell>
                <TableCell>{EXTERNAL_CA_TYPE_NAME_MAP[ca.type] || ca.type}</TableCell>
                <TableCell>
                  <Badge variant={getCaStatusBadgeVariant(ca.status)}>
                    {caStatusToNameMap[ca.status]}
                  </Badge>
                </TableCell>
                <TableCell onClick={(e) => e.stopPropagation()}>
                  <PkiResourceRoleBadge
                    resourceType={PkiResourceType.CertificateAuthority}
                    resourceId={ca.id}
                    role={gates.role(ca.id)}
                    isProjectAdmin={gates.isProjectAdmin}
                    isLoading={gates.isLoading}
                    isError={gates.isError}
                  />
                </TableCell>
                <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <IconButton variant="ghost" size="xs" aria-label="CA actions">
                        <MoreHorizontalIcon />
                      </IconButton>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent className="min-w-40" align="end" sideOffset={2}>
                      <BlockedActionTooltip reason={editReason}>
                        <DropdownMenuItem
                          isDisabled={Boolean(editReason)}
                          isDisabledFocusable={Boolean(editReason)}
                          onClick={(e) => {
                            e.stopPropagation();
                            handlePopUpOpen("ca", {
                              caId: ca.id,
                              name: ca.name,
                              type: ca.type
                            });
                          }}
                        >
                          <PencilIcon />
                          Edit CA
                        </DropdownMenuItem>
                      </BlockedActionTooltip>
                      {(ca.status === CaStatus.ACTIVE || ca.status === CaStatus.DISABLED) && (
                        <BlockedActionTooltip reason={editReason}>
                          <DropdownMenuItem
                            isDisabled={Boolean(editReason)}
                            isDisabledFocusable={Boolean(editReason)}
                            onClick={(e) => {
                              e.stopPropagation();
                              handlePopUpOpen("caStatus", {
                                caId: ca.id,
                                type: ca.type,
                                status:
                                  ca.status === CaStatus.ACTIVE
                                    ? CaStatus.DISABLED
                                    : CaStatus.ACTIVE
                              });
                            }}
                          >
                            <BanIcon />
                            {`${ca.status === CaStatus.ACTIVE ? "Disable" : "Enable"} CA`}
                          </DropdownMenuItem>
                        </BlockedActionTooltip>
                      )}
                      <BlockedActionTooltip reason={deleteReason}>
                        <DropdownMenuItem
                          isDisabled={Boolean(deleteReason)}
                          isDisabledFocusable={Boolean(deleteReason)}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleDeleteProtection(ca.id, ca.type, !ca.hasDeleteProtection);
                          }}
                        >
                          {ca.hasDeleteProtection ? <ShieldOffIcon /> : <ShieldCheckIcon />}
                          {`${ca.hasDeleteProtection ? "Disable" : "Enable"} Delete Protection`}
                        </DropdownMenuItem>
                      </BlockedActionTooltip>
                      <DropdownMenuItem
                        onClick={(e) => {
                          e.stopPropagation();
                          setAccessCa({ id: ca.id, name: ca.name, type: ca.type });
                        }}
                      >
                        <UsersIcon />
                        {canManageAccess ? "Manage access" : "View access"}
                      </DropdownMenuItem>
                      <DeleteCaMenuItem
                        hasDeleteProtection={ca.hasDeleteProtection}
                        accessReason={deleteReason}
                        onClick={(e) => {
                          e.stopPropagation();
                          handlePopUpOpen("deleteCa", {
                            caId: ca.id,
                            type: ca.type
                          });
                        }}
                      >
                        <Trash2Icon />
                        Delete CA
                      </DeleteCaMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {accessCa && (
        <PkiResourceAccessModal
          resourceType={PkiResourceType.CertificateAuthority}
          caType={accessCa.type}
          resourceId={accessCa.id}
          resourceName={accessCa.name}
          isOpen={Boolean(accessCa)}
          onOpenChange={(open) => {
            if (!open) setAccessCa(null);
          }}
        />
      )}
    </>
  );
};
