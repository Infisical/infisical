import { subject } from "@casl/ability";
import { format } from "date-fns";
import { BanIcon, MoreHorizontalIcon, ScrollTextIcon, Trash2Icon } from "lucide-react";
import { twMerge } from "tailwind-merge";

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
  RowLink,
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
  useProject,
  useProjectPermission
} from "@app/context";
import { getInstancePinningLink } from "@app/helpers/project";
import { CaStatus, CaType, useListCasByTypeAndProjectId } from "@app/hooks/api";
import {
  caStatusToNameMap,
  caTypeToNameMap,
  getCaStatusBadgeVariant
} from "@app/hooks/api/ca/constants";
import { TInternalCertificateAuthority } from "@app/hooks/api/ca/types";
import { PkiResourceType } from "@app/hooks/api/pkiResourceAccess/types";
import { UsePopUpState } from "@app/hooks/usePopUp";

import { BlockedActionTooltip } from "../../CertificatesPage/components/BlockedActionTooltip";
import { PkiResourceRoleBadge, usePkiRowGates } from "../../components/PkiResourceAccess";
import { DeleteCaMenuItem } from "./DeleteCaMenuItem";

type Props = {
  handlePopUpOpen: (
    popUpName: keyof UsePopUpState<["installCaCert", "caCert", "deleteCa", "caStatus"]>,
    data?: {
      caId?: string;
      caName?: string;
      dn?: string;
      status?: CaStatus;
    }
  ) => void;
};

export const CaTable = ({ handlePopUpOpen }: Props) => {
  const { currentProject } = useProject();
  const { permission } = useProjectPermission();
  const { data, isPending } = useListCasByTypeAndProjectId(CaType.INTERNAL);
  const gates = usePkiRowGates(PkiResourceType.CertificateAuthority);
  const cas = data as TInternalCertificateAuthority[];

  if (isPending) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  }

  if (!cas || cas.length === 0) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyTitle>No existing internal certificate authorities</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Type</TableHead>
          <TableHead>Valid Until</TableHead>
          <TableHead>Access</TableHead>
          <TableHead className="w-5" />
        </TableRow>
      </TableHeader>
      <TableBody>
        {cas.map((ca) => {
          const canReadCa = permission.can(
            ProjectPermissionCertificateAuthorityActions.Read,
            subject(ProjectPermissionSub.CertificateAuthorities, {
              name: ca.name
            })
          );
          const editReason = gates.editReason(ca.id);

          return (
            <TableRow
              className={twMerge(!canReadCa && "cursor-not-allowed opacity-60")}
              key={`ca-${ca.id}`}
              linked={canReadCa}
            >
              <TableCell>
                <RowLink
                  {...getInstancePinningLink(currentProject.orgId, currentProject, `ca/${ca.id}`)!}
                  disabled={!canReadCa}
                >
                  {ca.name}
                </RowLink>
              </TableCell>
              <TableCell>
                <Badge variant={getCaStatusBadgeVariant(ca.status)}>
                  {caStatusToNameMap[ca.status]}
                </Badge>
              </TableCell>
              <TableCell>{caTypeToNameMap[ca.configuration.type]}</TableCell>
              <TableCell>
                <div className="flex items-center">
                  <p>
                    {ca.configuration.notAfter
                      ? format(new Date(ca.configuration.notAfter), "yyyy-MM-dd")
                      : "-"}
                  </p>
                </div>
              </TableCell>
              <TableCell data-row-interactive>
                <PkiResourceRoleBadge
                  resourceType={PkiResourceType.CertificateAuthority}
                  resourceId={ca.id}
                  role={gates.role(ca.id)}
                  isProjectAdmin={gates.isProjectAdmin}
                  isLoading={gates.isLoading}
                  isError={gates.isError}
                />
              </TableCell>
              <TableCell className="text-right" data-row-interactive>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton variant="ghost" size="xs" aria-label="CA actions">
                      <MoreHorizontalIcon />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent className="min-w-40" align="end" sideOffset={2}>
                    {ca.status === CaStatus.PENDING_CERTIFICATE && (
                      <BlockedActionTooltip reason={editReason}>
                        <DropdownMenuItem
                          isDisabled={Boolean(editReason)}
                          isDisabledFocusable={Boolean(editReason)}
                          onClick={(e) => {
                            e.stopPropagation();
                            handlePopUpOpen("installCaCert", {
                              caId: ca.id
                            });
                          }}
                        >
                          <ScrollTextIcon />
                          Install CA Certificate
                        </DropdownMenuItem>
                      </BlockedActionTooltip>
                    )}
                    {ca.status !== CaStatus.PENDING_CERTIFICATE && (
                      <ProjectPermissionCan
                        I={ProjectPermissionCertificateAuthorityActions.Read}
                        a={subject(ProjectPermissionSub.CertificateAuthorities, {
                          name: ca.name
                        })}
                      >
                        {(isAllowed) => (
                          <DropdownMenuItem
                            isDisabled={!isAllowed}
                            onClick={(e) => {
                              e.stopPropagation();
                              handlePopUpOpen("caCert", {
                                caId: ca.id
                              });
                            }}
                          >
                            <ScrollTextIcon />
                            View Certificate
                          </DropdownMenuItem>
                        )}
                      </ProjectPermissionCan>
                    )}
                    {(ca.status === CaStatus.ACTIVE || ca.status === CaStatus.DISABLED) && (
                      <BlockedActionTooltip reason={editReason}>
                        <DropdownMenuItem
                          isDisabled={Boolean(editReason)}
                          isDisabledFocusable={Boolean(editReason)}
                          onClick={(e) => {
                            e.stopPropagation();
                            handlePopUpOpen("caStatus", {
                              caId: ca.id,
                              status:
                                ca.status === CaStatus.ACTIVE ? CaStatus.DISABLED : CaStatus.ACTIVE
                            });
                          }}
                        >
                          <BanIcon />
                          {`${ca.status === CaStatus.ACTIVE ? "Disable" : "Enable"} CA`}
                        </DropdownMenuItem>
                      </BlockedActionTooltip>
                    )}
                    <DeleteCaMenuItem
                      hasDeleteProtection={ca.hasDeleteProtection}
                      accessReason={gates.deleteReason(ca.id)}
                      onClick={(e) => {
                        e.stopPropagation();
                        handlePopUpOpen("deleteCa", {
                          caId: ca.id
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
  );
};
