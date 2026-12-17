import { useMemo } from "react";
import { subject } from "@casl/ability";
import { format, formatDistance } from "date-fns";
import { ClockAlertIcon, ClockIcon, EllipsisIcon, PencilIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { ProjectPermissionCan } from "@app/components/permissions";
import {
  templateManagedMessage,
  useTemplateManagedResources
} from "@app/components/project/TemplateManagedBadge";
import {
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  PageLoader,
  RowLink,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  ProjectPermissionActions,
  ProjectPermissionSub,
  useOrganization,
  useProject,
  useProjectPermission
} from "@app/context";
import { getInstancePinningLink, getProjectBaseURL } from "@app/helpers/project";
import { formatProjectRoleName } from "@app/helpers/roles";
import { usePopUp, useScopeVariant } from "@app/hooks";
import { useUpdateProjectIdentityMembership } from "@app/hooks/api";
import { IdentityProjectMembershipV1 } from "@app/hooks/api/identities/types";
import { ProjectType } from "@app/hooks/api/projects/types";
import { ProjectTemplateV2ManagedResourceType } from "@app/hooks/api/projectTemplatesV2";
import { TProjectRole } from "@app/hooks/api/roles/types";
import {
  canModifyByGrantConditions,
  getIdentityAssignRoleConditions
} from "@app/lib/fn/permission";

import { IdentityActionConfirmationDialog } from "../IdentityActionConfirmationDialog";
import { TIdentityRole } from "./identityRoleAssignment";
import { IdentityRoleModify } from "./IdentityRoleModify";
import { IdentitySingleRoleModify } from "./IdentitySingleRoleModify";

type Props = {
  identityMembershipDetails: IdentityProjectMembershipV1;
  isMembershipDetailsLoading?: boolean;
};

export const IdentityRoleDetailsSection = ({
  identityMembershipDetails,
  isMembershipDetailsLoading
}: Props) => {
  const scopeVariant = useScopeVariant();
  const { currentOrg } = useOrganization();
  const { currentProject } = useProject();
  const { permission } = useProjectPermission();
  const { popUp, handlePopUpOpen, handlePopUpToggle, handlePopUpClose } = usePopUp([
    "deleteRole",
    "modifyRole",
    "modifySingleRole"
  ] as const);
  const { mutateAsync: updateIdentityProjectMembership } = useUpdateProjectIdentityMembership();
  const templateManagedBy = useTemplateManagedResources(currentProject.id);
  // A project-owned identity is managed by the identity itself, not its membership.
  const managedBy = identityMembershipDetails
    ? (templateManagedBy(
        ProjectTemplateV2ManagedResourceType.Membership,
        identityMembershipDetails.id
      ) ??
      templateManagedBy(
        ProjectTemplateV2ManagedResourceType.Identity,
        identityMembershipDetails.identity.id
      ))
    : undefined;

  const assignRoleConditions = useMemo(
    () => getIdentityAssignRoleConditions(permission),
    [permission]
  );

  const canModifyIdentityRoles = useMemo(() => {
    const targetIdentityId = identityMembershipDetails?.identity?.id;
    if (!targetIdentityId) return false;

    return canModifyByGrantConditions({
      targetValue: targetIdentityId,
      allowed: assignRoleConditions?.identityIds,
      forbidden: assignRoleConditions?.forbiddenIdentityIds
    });
  }, [assignRoleConditions, identityMembershipDetails?.identity?.id]);

  const handleRoleDelete = async () => {
    const { id } = popUp.deleteRole.data as TProjectRole;
    const updatedRoles = identityMembershipDetails?.roles?.filter((el) => el.id !== id);
    await updateIdentityProjectMembership({
      projectId: currentProject?.id || "",
      projectType: currentProject?.type,
      identityId: identityMembershipDetails.identity.id,
      roles: updatedRoles.map(
        ({
          role,
          customRoleSlug,
          isTemporary,
          temporaryMode,
          temporaryRange,
          temporaryAccessStartTime,
          temporaryAccessEndTime
        }) => ({
          role: role === "custom" ? customRoleSlug : role,
          ...(isTemporary
            ? {
                isTemporary,
                temporaryMode,
                temporaryRange,
                temporaryAccessStartTime,
                temporaryAccessEndTime
              }
            : {
                isTemporary
              })
        })
      )
    });
    createNotification({ type: "success", text: "Successfully removed role" });
    handlePopUpClose("deleteRole");
  };

  const hasRoles = Boolean(identityMembershipDetails?.roles.length);
  const isCertManager = currentProject?.type === ProjectType.CertificateManager;
  const isPam = currentProject?.type === ProjectType.PAM;
  // Products where the underlying project is an internal detail the user never sees
  const isSecretScanning = currentProject?.type === ProjectType.SecretScanning;
  const isStandaloneProduct = isCertManager || isPam || isSecretScanning;
  // PAM has a single built-in product role edited from its own Access Control page; the generic
  // multi-role editor (custom roles, temporary access) doesn't apply, so the card is read-only here.
  const isRoleEditable = !isPam;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>{isStandaloneProduct ? "Roles" : "Project Roles"}</CardTitle>
          <CardDescription>Manage roles assigned to this machine identity</CardDescription>
          {hasRoles && isRoleEditable && (
            <CardAction>
              <ProjectPermissionCan
                I={ProjectPermissionActions.Edit}
                a={subject(ProjectPermissionSub.Identity, {
                  identityId: identityMembershipDetails.identity.id
                })}
              >
                {(isAllowed) => {
                  const isEditDisabled =
                    !isAllowed || !canModifyIdentityRoles || Boolean(managedBy);
                  const button = (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        handlePopUpOpen("modifyRole");
                      }}
                      isDisabled={isEditDisabled}
                    >
                      <PencilIcon />
                      Edit Roles
                    </Button>
                  );
                  return isEditDisabled ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-block">{button}</span>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-xs">
                        {managedBy
                          ? templateManagedMessage(managedBy)
                          : "You don't have permission to edit this identity's roles"}
                      </TooltipContent>
                    </Tooltip>
                  ) : (
                    button
                  );
                }}
              </ProjectPermissionCan>
            </CardAction>
          )}
        </CardHeader>
        <CardContent>
          {
            /* eslint-disable-next-line no-nested-ternary */
            isMembershipDetailsLoading ? (
              <div className="h-40">
                <PageLoader lottieClassName="w-16" />
              </div>
            ) : hasRoles ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-1/2">Role</TableHead>
                    <TableHead className="w-1/2">Duration</TableHead>
                    <TableHead className="w-5" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {identityMembershipDetails?.roles?.map((roleDetails) => {
                    const roleSlug =
                      roleDetails.role === "custom" ? roleDetails.customRoleSlug : roleDetails.role;
                    const isTemporary = roleDetails?.isTemporary;
                    const isExpired =
                      roleDetails.isTemporary &&
                      new Date() > new Date(roleDetails.temporaryAccessEndTime || "");

                    let text = "Permanent";
                    let toolTipText = "Non-Expiring Access";
                    if (roleDetails.isTemporary) {
                      if (isExpired) {
                        text = "Access Expired";
                        toolTipText = "Timed Access Expired";
                      } else {
                        text = formatDistance(
                          new Date(roleDetails.temporaryAccessEndTime || ""),
                          new Date()
                        );
                        toolTipText = `Until ${format(
                          new Date(roleDetails.temporaryAccessEndTime || ""),
                          "yyyy-MM-dd hh:mm:ss aaa"
                        )}`;
                      }
                    }

                    const roleLink =
                      getInstancePinningLink(currentOrg.id, currentProject, `roles/${roleSlug}`) ??
                      ({
                        to: `${getProjectBaseURL(currentProject.type)}/roles/$roleSlug`,
                        params: {
                          orgId: currentOrg.id,
                          projectId: currentProject.id,
                          roleSlug
                        }
                      } as const);

                    return (
                      <TableRow
                        key={`user-project-identity-${roleDetails?.id}`}
                        linked={!isStandaloneProduct}
                      >
                        <TableCell className="max-w-0 truncate">
                          <RowLink {...roleLink} disabled={isStandaloneProduct}>
                            {roleDetails.role === "custom"
                              ? roleDetails.customRoleName
                              : formatProjectRoleName(roleDetails.role)}
                          </RowLink>
                        </TableCell>
                        <TableCell>
                          {isTemporary ? (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Badge
                                  className="capitalize"
                                  variant={isExpired ? "danger" : "warning"}
                                  data-row-interactive
                                >
                                  {isExpired ? <ClockAlertIcon /> : <ClockIcon />}
                                  {text}
                                </Badge>
                              </TooltipTrigger>
                              <TooltipContent>{toolTipText}</TooltipContent>
                            </Tooltip>
                          ) : (
                            text
                          )}
                        </TableCell>
                        <TableCell>
                          {isRoleEditable && (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <IconButton
                                  aria-label={`Open actions for ${
                                    roleDetails.role === "custom"
                                      ? roleDetails.customRoleName
                                      : formatProjectRoleName(roleDetails.role)
                                  } role`}
                                  size="xs"
                                  variant="ghost"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <EllipsisIcon />
                                </IconButton>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <ProjectPermissionCan
                                  I={ProjectPermissionActions.Edit}
                                  a={subject(ProjectPermissionSub.Identity, {
                                    identityId: identityMembershipDetails.identity.id
                                  })}
                                >
                                  {(isAllowed) => (
                                    <>
                                      <DropdownMenuItem
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          handlePopUpOpen("modifySingleRole", roleDetails);
                                        }}
                                        isDisabled={
                                          !isAllowed ||
                                          !canModifyIdentityRoles ||
                                          Boolean(managedBy)
                                        }
                                      >
                                        Modify Role
                                      </DropdownMenuItem>
                                      <DropdownMenuItem
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          handlePopUpOpen("deleteRole", {
                                            id: roleDetails?.id,
                                            slug: roleDetails?.customRoleName || roleDetails?.role
                                          });
                                        }}
                                        isDisabled={
                                          !isAllowed ||
                                          !canModifyIdentityRoles ||
                                          Boolean(managedBy)
                                        }
                                        variant="danger"
                                      >
                                        Remove Role
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                </ProjectPermissionCan>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            ) : (
              <Empty className="border">
                <EmptyHeader>
                  <EmptyTitle>This machine identity doesn&apos;t have any roles</EmptyTitle>
                  <EmptyDescription>Give this machine identity one or more roles</EmptyDescription>
                </EmptyHeader>
                {isRoleEditable && (
                  <EmptyContent>
                    <ProjectPermissionCan
                      I={ProjectPermissionActions.Edit}
                      a={subject(ProjectPermissionSub.Identity, {
                        identityId: identityMembershipDetails.identity.id
                      })}
                    >
                      {(isAllowed) => {
                        const isEditDisabled =
                          !isAllowed || !canModifyIdentityRoles || Boolean(managedBy);
                        const button = (
                          <Button
                            variant={scopeVariant}
                            size="xs"
                            onClick={() => {
                              handlePopUpOpen("modifyRole");
                            }}
                            isDisabled={isEditDisabled}
                          >
                            <PencilIcon />
                            Edit Roles
                          </Button>
                        );
                        return isEditDisabled ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="inline-block">{button}</span>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-xs">
                              {managedBy
                                ? templateManagedMessage(managedBy)
                                : "You don't have permission to edit this identity's roles"}
                            </TooltipContent>
                          </Tooltip>
                        ) : (
                          button
                        );
                      }}
                    </ProjectPermissionCan>
                  </EmptyContent>
                )}
              </Empty>
            )
          }
        </CardContent>
      </Card>
      <IdentityActionConfirmationDialog
        open={popUp.deleteRole.isOpen}
        confirmationText="remove"
        title={`Remove role ${(popUp?.deleteRole?.data as TProjectRole)?.slug || ""}?`}
        description="The machine identity will lose the permissions granted by this role."
        actionLabel="Remove Role"
        onOpenChange={(isOpen) => handlePopUpToggle("deleteRole", isOpen)}
        onConfirm={handleRoleDelete}
      />
      <Dialog
        open={popUp.modifySingleRole.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("modifySingleRole", isOpen)}
      >
        <DialogContent className="overflow-visible sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Edit Role</DialogTitle>
            <DialogDescription>
              Update this role assignment and its access duration.
            </DialogDescription>
          </DialogHeader>
          {popUp.modifySingleRole.data && (
            <IdentitySingleRoleModify
              identityProjectMembership={identityMembershipDetails}
              role={popUp.modifySingleRole.data as TIdentityRole}
              onSuccess={() => handlePopUpClose("modifySingleRole")}
            />
          )}
        </DialogContent>
      </Dialog>
      <Sheet
        open={popUp.modifyRole.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("modifyRole", isOpen)}
      >
        <SheetContent className="sm:max-w-xl">
          <SheetHeader>
            <SheetTitle>Roles</SheetTitle>
            <SheetDescription>
              {isStandaloneProduct
                ? "Select one or more of the pre-defined roles to configure access."
                : "Select one or more of the pre-defined or custom roles to configure project permissions."}
            </SheetDescription>
          </SheetHeader>
          <IdentityRoleModify
            identityProjectMembership={identityMembershipDetails}
            onClose={() => handlePopUpClose("modifyRole")}
          />
        </SheetContent>
      </Sheet>
    </>
  );
};
