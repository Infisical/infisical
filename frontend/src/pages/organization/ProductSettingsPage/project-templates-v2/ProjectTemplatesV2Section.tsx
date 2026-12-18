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
import {
  TProjectTemplateV2Summary,
  useDeleteProjectTemplateV2,
  useListProjectTemplatesV2
} from "@app/hooks/api/projectTemplatesV2";

import { TemplateV2SyncSummaryBadges } from "./components/TemplateV2SyncStatusBadge";
import { ProjectTemplateV2DetailsModal } from "./ProjectTemplateV2DetailsModal";

type Props = {
  projectType: ProjectType;
  getTemplateLink: (templateId: string) => LinkOptions;
};

const skeletonRowIds = [
  "template-v2-skeleton-1",
  "template-v2-skeleton-2",
  "template-v2-skeleton-3"
];

const tableColumnKeys = ["name", "linked", "sync", "applied", "actions"];

export const ProjectTemplatesV2Section = ({ projectType, getTemplateLink }: Props) => {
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

  const { popUp, handlePopUpOpen, handlePopUpToggle, handlePopUpClose } = usePopUp([
    "upgradePlan",
    "addTemplate",
    "deleteTemplate"
  ] as const);

  const templateToDelete = popUp.deleteTemplate.data as TProjectTemplateV2Summary | undefined;

  const handleDeleteTemplate = async () => {
    if (!templateToDelete) return;
    await deleteTemplate.mutateAsync({ templateId: templateToDelete.id });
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
            <Badge variant="neutral">v2</Badge>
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
                      handlePopUpOpen("upgradePlan", { isEnterpriseFeature: true });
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
                  <TableHead>Name</TableHead>
                  <TableHead>Linked Projects</TableHead>
                  <TableHead>Sync Status</TableHead>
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
                        <RowLink {...getTemplateLink(template.id)}>{template.name}</RowLink>
                        {template.description && (
                          <span className="truncate text-xs text-muted">
                            {template.description}
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell>{template.linkedProjectCount}</TableCell>
                    <TableCell>
                      <TemplateV2SyncSummaryBadges summary={template.syncSummary} />
                    </TableCell>
                    <TableCell className="text-muted">
                      {template.lastAppliedAt
                        ? formatDistanceToNow(new Date(template.lastAppliedAt), {
                            addSuffix: true
                          })
                        : "Never"}
                    </TableCell>
                    <TableCell className="w-5">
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
        description="Linked projects keep everything they already got from it. This can't be undone."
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
