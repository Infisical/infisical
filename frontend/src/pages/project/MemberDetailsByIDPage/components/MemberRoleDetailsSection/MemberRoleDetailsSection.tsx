import { useMemo } from "react";
import { format, formatDistance } from "date-fns";
import { ClockAlertIcon, ClockIcon, EllipsisIcon, PencilIcon } from "lucide-react";
import picomatch from "picomatch";

import { createNotification } from "@app/components/notifications";
import { ProjectPermissionCan } from "@app/components/permissions";
import {
  templateManagedMessage,
  useTemplateManagedResources
} from "@app/components/project/TemplateManagedBadge";
import { ConfirmationAlertDialog, PageLoader } from "@app/components/v3";
import {
  Alert,
  AlertDescription,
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
} from "@app/components/v3/generic";
import {
  ProjectPermissionActions,
  ProjectPermissionSub,
  useOrganization,
  useProject,
  useProjectPermission,
  useUser
} from "@app/context";
import { getInstancePinningLink, getProjectBaseURL, hidesProjects } from "@app/helpers/project";
import { formatProjectRoleName } from "@app/helpers/roles";
import { usePopUp, useScopeVariant } from "@app/hooks";
import { useUpdateUserWorkspaceRole } from "@app/hooks/api";
import { ProjectType } from "@app/hooks/api/projects/types";
import { ProjectTemplateV2ManagedResourceType } from "@app/hooks/api/projectTemplatesV2";
import { TProjectRole } from "@app/hooks/api/roles/types";
import { TWorkspaceUser } from "@app/hooks/api/types";
import { canModifyByGrantConditions, getMemberAssignRoleConditions } from "@app/lib/fn/permission";

import { MemberMultiRoleModify } from "./MemberMultiRoleModify";
import { MemberSingleRoleModify } from "./MemberSingleRoleModify";

type Props = {
  membershipDetails: TWorkspaceUser;
  isMembershipDetailsLoading?: boolean;
  onOpenUpgradeModal: () => void;
};

export const MemberRoleDetailsSection = ({
  membershipDetails,
  isMembershipDetailsLoading,
  onOpenUpgradeModal
}: Props) => {
  const scopeVariant = useScopeVariant();
  const { user } = useUser();
  const userId = user?.id;
  const { currentOrg } = useOrganization();
  const { projectId, currentProject } = useProject();
  const { permission } = useProjectPermission();

  const templateManagedBy = useTemplateManagedResources(projectId);
  const managedBy = membershipDetails?.id
    ? templateManagedBy(ProjectTemplateV2ManagedResourceType.Membership, membershipDetails.id)
    : undefined;

  const assignRoleConditions = useMemo(
    () => getMemberAssignRoleConditions(permission),
    [permission]
  );

  const canModifyMemberRoles = useMemo(() => {
    const memberEmail = membershipDetails?.user?.email;
    if (!memberEmail) return false;

    return canModifyByGrantConditions({
      targetValue: memberEmail,
      allowed: assignRoleConditions?.emails,
      forbidden: assignRoleConditions?.forbiddenEmails,
      isMatch: (value, pattern) => picomatch.isMatch(value, pattern)
    });
  }, [assignRoleConditions, membershipDetails?.user?.email]);

  const { popUp, handlePopUpOpen, handlePopUpToggle, handlePopUpClose } = usePopUp([
    "deleteRole",
    "modifyManyRoles",
    "modifyRole"
  ] as const);
  const updateUserWorkspaceRole = useUpdateUserWorkspaceRole();

  const isOwnProjectMembershipDetails = userId === membershipDetails?.user?.id;
  const isCertManager = currentProject?.type === ProjectType.CertificateManager;

  const handleRoleDelete = async () => {
    const { id } = popUp.deleteRole.data as TProjectRole;
    const updatedRoles = membershipDetails?.roles?.filter((el) => el.id !== id);
    await updateUserWorkspaceRole.mutateAsync({
      projectId,
      projectType: currentProject?.type,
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
      ),
      membershipId: isCertManager ? membershipDetails.user.id : membershipDetails.id
    });
    createNotification({ type: "success", text: "Successfully removed role" });
    handlePopUpClose("deleteRole");
  };

  const hasRoles = Boolean(membershipDetails?.roles.length);

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>{hidesProjects(currentProject?.type) ? "Roles" : "Project Roles"}</CardTitle>
          <CardDescription>Manage roles assigned to this user</CardDescription>
          {!isOwnProjectMembershipDetails && hasRoles && (
            <CardAction>
              <ProjectPermissionCan
                I={ProjectPermissionActions.Edit}
                a={ProjectPermissionSub.Member}
              >
                {(isAllowed) => {
                  const isEditDisabled = !isAllowed || !canModifyMemberRoles || Boolean(managedBy);
                  const button = (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        handlePopUpOpen("modifyManyRoles");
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
                          : "You don't have permission to edit this user's roles"}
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
              <div className="h-40 w-full">
                <PageLoader lottieClassName="w-16" />
              </div>
            ) : hasRoles ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-1/2">Role</TableHead>
                    <TableHead className="w-1/2">Duration</TableHead>
                    {!isOwnProjectMembershipDetails && <TableHead className="w-5" />}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {membershipDetails?.roles?.map((roleDetails) => {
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

                    const roleSlug =
                      roleDetails.role === "custom" ? roleDetails.customRoleSlug : roleDetails.role;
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
                        className="group h-10"
                        key={`user-project-identity-${roleDetails?.id}`}
                        linked={!isCertManager}
                      >
                        <TableCell className="max-w-0 truncate">
                          <RowLink {...roleLink} disabled={isCertManager}>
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
                        {!isOwnProjectMembershipDetails && (
                          <TableCell>
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <IconButton
                                  size="xs"
                                  variant="ghost"
                                  aria-label="Open role actions"
                                  onClick={(e) => e.stopPropagation()}
                                  onKeyDown={(e) => e.stopPropagation()}
                                >
                                  <EllipsisIcon />
                                </IconButton>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <ProjectPermissionCan
                                  I={ProjectPermissionActions.Edit}
                                  a={ProjectPermissionSub.Member}
                                >
                                  {(isAllowed) => (
                                    <DropdownMenuItem
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handlePopUpOpen("modifyRole", roleDetails);
                                      }}
                                      isDisabled={
                                        !isAllowed || !canModifyMemberRoles || Boolean(managedBy)
                                      }
                                    >
                                      Modify Role
                                    </DropdownMenuItem>
                                  )}
                                </ProjectPermissionCan>
                                <ProjectPermissionCan
                                  I={ProjectPermissionActions.Edit}
                                  a={ProjectPermissionSub.Member}
                                >
                                  {(isAllowed) => (
                                    <DropdownMenuItem
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handlePopUpOpen("deleteRole", {
                                          id: roleDetails?.id,
                                          slug: roleDetails?.customRoleName || roleDetails?.role
                                        });
                                      }}
                                      isDisabled={
                                        !isAllowed || !canModifyMemberRoles || Boolean(managedBy)
                                      }
                                      variant="danger"
                                    >
                                      Remove Role
                                    </DropdownMenuItem>
                                  )}
                                </ProjectPermissionCan>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </TableCell>
                        )}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            ) : (
              <Empty className="border">
                <EmptyHeader>
                  <EmptyTitle>This user doesn&apos;t have any roles</EmptyTitle>
                  <EmptyDescription>Give this user one or more roles</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <ProjectPermissionCan
                    I={ProjectPermissionActions.Edit}
                    a={ProjectPermissionSub.Member}
                  >
                    {(isAllowed) => {
                      const isEditDisabled =
                        !isAllowed ||
                        isOwnProjectMembershipDetails ||
                        !canModifyMemberRoles ||
                        Boolean(managedBy);
                      const button = (
                        <Button
                          variant={scopeVariant}
                          size="xs"
                          onClick={() => {
                            handlePopUpOpen("modifyManyRoles");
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
                              : "You don't have permission to edit this user's roles"}
                          </TooltipContent>
                        </Tooltip>
                      ) : (
                        button
                      );
                    }}
                  </ProjectPermissionCan>
                </EmptyContent>
              </Empty>
            )
          }
        </CardContent>
      </Card>

      <ConfirmationAlertDialog
        isOpen={popUp.deleteRole.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("deleteRole", isOpen)}
        title={`Remove role "${(popUp?.deleteRole?.data as TProjectRole)?.slug}"?`}
        description={
          <Alert variant="danger" appearance="borderless">
            <AlertDescription>This role will no longer grant access to this user.</AlertDescription>
          </Alert>
        }
        confirmKey="remove"
        confirmLabel="Remove Role"
        isPending={updateUserWorkspaceRole.isPending}
        onConfirm={handleRoleDelete}
      />
      <Sheet
        open={popUp.modifyManyRoles.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("modifyManyRoles", isOpen)}
      >
        <SheetContent className="flex flex-col gap-0 sm:max-w-xl">
          <SheetHeader className="border-b">
            <SheetTitle>Roles</SheetTitle>
            <SheetDescription>
              {isCertManager
                ? "Select one or more of the pre-defined or custom roles to configure Certificate Manager permissions."
                : "Select one or more of the pre-defined or custom roles to configure project permissions."}
            </SheetDescription>
          </SheetHeader>
          <MemberMultiRoleModify
            projectMember={membershipDetails}
            onOpenUpgradeModal={onOpenUpgradeModal}
            onClose={() => handlePopUpClose("modifyManyRoles")}
          />
        </SheetContent>
      </Sheet>
      <Dialog
        open={popUp.modifyRole.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("modifyRole", isOpen)}
      >
        <DialogContent className="overflow-visible sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Edit Role</DialogTitle>
            <DialogDescription>
              Update this role assignment and its access duration.
            </DialogDescription>
          </DialogHeader>
          {popUp.modifyRole.data && (
            <MemberSingleRoleModify
              projectMember={membershipDetails}
              role={popUp.modifyRole.data as TWorkspaceUser["roles"][number]}
              onOpenUpgradeModal={onOpenUpgradeModal}
              onSuccess={() => handlePopUpClose("modifyRole")}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
};
