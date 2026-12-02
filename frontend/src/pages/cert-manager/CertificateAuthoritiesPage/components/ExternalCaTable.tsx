import { subject } from "@casl/ability";
import {
  BanIcon,
  MoreHorizontalIcon,
  PencilIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  Trash2Icon
} from "lucide-react";
import { twMerge } from "tailwind-merge";

import { createNotification } from "@app/components/notifications";
import { ProjectPermissionCan } from "@app/components/permissions";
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
import {
  ProjectPermissionCertificateAuthorityActions,
  ProjectPermissionSub,
  useProjectPermission
} from "@app/context";
import { CaStatus, CaType, useListExternalCasByProjectId, useUpdateCa } from "@app/hooks/api";
import {
  caStatusToNameMap,
  EXTERNAL_CA_TYPE_NAME_MAP,
  getCaStatusBadgeVariant
} from "@app/hooks/api/ca/constants";
import { UsePopUpState } from "@app/hooks/usePopUp";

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
  const { permission } = useProjectPermission();
  const { data, isPending } = useListExternalCasByProjectId();
  const { mutateAsync: updateCa } = useUpdateCa();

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
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Type</TableHead>
          <TableHead>Status</TableHead>
          <TableHead className="w-5" />
        </TableRow>
      </TableHeader>
      <TableBody>
        {data.map((ca) => {
          const canEditCa = permission.can(
            ProjectPermissionCertificateAuthorityActions.Edit,
            subject(ProjectPermissionSub.CertificateAuthorities, {
              name: ca.name
            })
          );

          return (
            <TableRow
              className={twMerge(!canEditCa && "cursor-not-allowed opacity-60")}
              key={`ca-${ca.id}`}
              onClick={() =>
                canEditCa &&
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
              <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton variant="ghost" size="xs" aria-label="CA actions">
                      <MoreHorizontalIcon />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent className="min-w-40" align="end" sideOffset={2}>
                    <ProjectPermissionCan
                      I={ProjectPermissionCertificateAuthorityActions.Edit}
                      a={subject(ProjectPermissionSub.CertificateAuthorities, {
                        name: ca.name
                      })}
                    >
                      {(isAllowed) => (
                        <DropdownMenuItem
                          isDisabled={!isAllowed}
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
                      )}
                    </ProjectPermissionCan>
                    {(ca.status === CaStatus.ACTIVE || ca.status === CaStatus.DISABLED) && (
                      <ProjectPermissionCan
                        I={ProjectPermissionCertificateAuthorityActions.Edit}
                        a={subject(ProjectPermissionSub.CertificateAuthorities, {
                          name: ca.name
                        })}
                      >
                        {(isAllowed) => (
                          <DropdownMenuItem
                            isDisabled={!isAllowed}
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
                        )}
                      </ProjectPermissionCan>
                    )}
                    <ProjectPermissionCan
                      I={ProjectPermissionCertificateAuthorityActions.Edit}
                      a={subject(ProjectPermissionSub.CertificateAuthorities, {
                        name: ca.name
                      })}
                    >
                      {(isAllowed) => (
                        <DropdownMenuItem
                          isDisabled={!isAllowed}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleDeleteProtection(ca.id, ca.type, !ca.hasDeleteProtection);
                          }}
                        >
                          {ca.hasDeleteProtection ? <ShieldOffIcon /> : <ShieldCheckIcon />}
                          {`${ca.hasDeleteProtection ? "Disable" : "Enable"} Delete Protection`}
                        </DropdownMenuItem>
                      )}
                    </ProjectPermissionCan>
                    <ProjectPermissionCan
                      I={ProjectPermissionCertificateAuthorityActions.Delete}
                      a={subject(ProjectPermissionSub.CertificateAuthorities, {
                        name: ca.name
                      })}
                    >
                      {(isAllowed) => (
                        <DeleteCaMenuItem
                          isAllowed={isAllowed}
                          hasDeleteProtection={ca.hasDeleteProtection}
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
                      )}
                    </ProjectPermissionCan>
                  </DropdownMenuContent>
                </DropdownMenu>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
};
