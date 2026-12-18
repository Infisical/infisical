import { useState } from "react";
import { type LinkOptions, useNavigate } from "@tanstack/react-router";
import { formatDistanceToNow } from "date-fns";
import { LayoutTemplate, PlusIcon, Search, Trash2 } from "lucide-react";

import { ProjectTemplatesUpgradeIntent, UpgradeGate } from "@app/components/license/UpgradeGate";
import { createNotification } from "@app/components/notifications";
import { OrgPermissionCan } from "@app/components/permissions";
import {
  Badge,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmationAlertDialog,
  Empty,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  RowLink,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@app/components/v3";
import { OrgPermissionActions, OrgPermissionSubjects, useSubscription } from "@app/context";
import { useDebounce, usePopUp } from "@app/hooks";
import { ProjectType } from "@app/hooks/api/projects/types";
import { useDeleteProjectTemplate } from "@app/hooks/api/projectTemplates";
import {
  TProjectTemplateV2Summary,
  useDeleteProjectTemplateV2,
  useListProjectTemplatesV2
} from "@app/hooks/api/projectTemplatesV2";

import { ProjectTemplateV2DetailsModal } from "./ProjectTemplateV2DetailsModal";

type Props = {
  projectType: ProjectType;
  getTemplateLink: (templateId: string) => LinkOptions;
  getLegacyTemplateLink: (templateId: string) => LinkOptions;
};

const skeletonRowIds = [
  "template-v2-skeleton-1",
  "template-v2-skeleton-2",
  "template-v2-skeleton-3"
];

const isNeverLinked = (template: TProjectTemplateV2Summary) =>
  template.isDefault || template.version === 1;

const tableColumnKeys = ["name", "linked", "applied", "actions"];

export const ProjectTemplatesV2Section = ({
  projectType,
  getTemplateLink,
  getLegacyTemplateLink
}: Props) => {
  const navigate = useNavigate();
  const { subscription } = useSubscription();
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search.trim());

  // Not gated on the plan: after a downgrade, saved templates stay listed so they can still be deleted.
  const { data, isPending } = useListProjectTemplatesV2({
    type: projectType,
    search: debouncedSearch || undefined
  });
  const templates = data?.projectTemplates ?? [];
  const deleteTemplate = useDeleteProjectTemplateV2();
  const deleteLegacyTemplate = useDeleteProjectTemplate();

  const { popUp, handlePopUpOpen, handlePopUpToggle, handlePopUpClose } = usePopUp([
    "upgradePlan",
    "addTemplate",
    "deleteTemplate"
  ] as const);

  const templateToDelete = popUp.deleteTemplate.data as TProjectTemplateV2Summary | undefined;

  const handleDeleteTemplate = async () => {
    if (!templateToDelete) return;
    if (templateToDelete.version === 1) {
      await deleteLegacyTemplate.mutateAsync({
        templateId: templateToDelete.id
      });
    } else {
      await deleteTemplate.mutateAsync({ templateId: templateToDelete.id });
    }
    createNotification({
      text: `Deleted project template "${templateToDelete.name}"`,
      type: "success"
    });
    handlePopUpClose("deleteTemplate");
  };

  const isLoading = isPending;
  const shouldShowEmptyState = !isPending && templates.length === 0;

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>
            <LayoutTemplate className="size-4 text-accent" />
            Project Templates
          </CardTitle>
          <CardDescription>
            Start new projects from a shared setup. Projects stay linked to their template, so
            changes reach them when you apply.
          </CardDescription>
          <CardAction>
            <OrgPermissionCan
              I={OrgPermissionActions.Create}
              a={OrgPermissionSubjects.ProjectTemplates}
            >
              {(isAllowed) => (
                <Button
                  variant="project"
                  isDisabled={!isAllowed}
                  onClick={() => {
                    if (!subscription?.projectTemplates) {
                      handlePopUpOpen("upgradePlan", {
                        isEnterpriseFeature: true
                      });
                      return;
                    }

                    handlePopUpOpen("addTemplate");
                  }}
                >
                  <PlusIcon />
                  Create Template
                </Button>
              )}
            </OrgPermissionCan>
          </CardAction>
        </CardHeader>
        <CardContent>
          <InputGroup className="mb-4">
            <InputGroupAddon>
              <Search className="size-4" />
            </InputGroupAddon>
            <InputGroupInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search templates..."
            />
          </InputGroup>
          {shouldShowEmptyState ? (
            <Empty className="border border-dashed">
              <EmptyHeader>
                <EmptyTitle>
                  {debouncedSearch
                    ? "No project templates match search"
                    : "No project templates found"}
                </EmptyTitle>
              </EmptyHeader>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Template</TableHead>
                  <TableHead>Linked Projects</TableHead>
                  <TableHead>Last Applied</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading &&
                  skeletonRowIds.map((rowId) => (
                    <TableRow key={rowId}>
                      {tableColumnKeys.map((columnKey) => (
                        <TableCell key={`${rowId}-${columnKey}`}>
                          <Skeleton className="h-5 w-full" />
                        </TableCell>
                      ))}
                    </TableRow>
                  ))}
                {templates.map((template) => (
                  <TableRow linked key={template.id}>
                    <TableCell>
                      <div className="flex flex-col">
                        <div className="flex items-center gap-2">
                          <RowLink
                            {...(template.version === 1
                              ? getLegacyTemplateLink(template.id)
                              : getTemplateLink(template.id))}
                          >
                            {template.name}
                          </RowLink>
                          {template.isDefault && <Badge variant="neutral">Built-in</Badge>}
                          {template.version === 1 && <Badge variant="neutral">Legacy</Badge>}
                        </div>
                        {template.description && (
                          <span className="truncate text-xs text-muted">
                            {template.description}
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className={isNeverLinked(template) ? "text-muted" : undefined}>
                      {isNeverLinked(template) ? "-" : template.linkedProjectCount}
                    </TableCell>
                    <TableCell className="text-muted">
                      {isNeverLinked(template) && "-"}
                      {!isNeverLinked(template) &&
                        (template.lastAppliedAt
                          ? formatDistanceToNow(new Date(template.lastAppliedAt), {
                              addSuffix: true
                            })
                          : "Never")}
                    </TableCell>
                    <TableCell className="w-5">
                      {!template.isDefault && (
                        <OrgPermissionCan
                          I={OrgPermissionActions.Delete}
                          a={OrgPermissionSubjects.ProjectTemplates}
                        >
                          {(isAllowed) => (
                            <IconButton
                              onClick={(e) => {
                                e.stopPropagation();
                                handlePopUpOpen("deleteTemplate", template);
                              }}
                              variant="ghost-muted"
                              aria-label="Delete template"
                              isDisabled={!isAllowed}
                            >
                              <Trash2 className="size-4" />
                            </IconButton>
                          )}
                        </OrgPermissionCan>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
      <ProjectTemplateV2DetailsModal
        projectType={projectType}
        isOpen={popUp.addTemplate.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("addTemplate", isOpen)}
        onCreated={(template) => navigate(getTemplateLink(template.id))}
      />
      <ConfirmationAlertDialog
        isOpen={popUp.deleteTemplate.isOpen}
        title={`Delete ${templateToDelete?.name ?? "template"}?`}
        confirmKey="delete"
        description={
          templateToDelete?.version === 1
            ? "Projects created from it keep their setup. This can't be undone."
            : "Linked projects keep everything they already got from it. This can't be undone."
        }
        onOpenChange={(isOpen) => handlePopUpToggle("deleteTemplate", isOpen)}
        onConfirm={handleDeleteTemplate}
      />
      <UpgradeGate
        paywallKey="organization.project-templates"
        isOpen={popUp.upgradePlan.isOpen}
        onOpenChange={(isOpen) => handlePopUpToggle("upgradePlan", isOpen)}
        intent={{
          ...ProjectTemplatesUpgradeIntent,
          isEnterpriseFeature: Boolean(popUp.upgradePlan.data?.isEnterpriseFeature)
        }}
      />
    </>
  );
};
