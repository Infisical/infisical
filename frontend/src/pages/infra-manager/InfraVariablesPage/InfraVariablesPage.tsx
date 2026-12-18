import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { MoreHorizontalIcon, PencilIcon, PlusIcon, TrashIcon, VariableIcon } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  PageHeader,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsList,
  TabsTrigger
} from "@app/components/v3";
import { ProjectPermissionSub, useOrganization, useProjectPermission } from "@app/context";
import { ProjectPermissionIacVariableActions } from "@app/context/ProjectPermissionContext/types";
import {
  formatInfraRelativeTime,
  INFRA_STACK_COPY,
  infraManagerActions,
  InfraVariableCategory,
  TInfraVariable,
  useInfraProject
} from "@app/hooks/api/infraManager";
import { ProjectType } from "@app/hooks/api/projects/types";

import { InfraLoadError } from "../components/InfraLoadError";
import { runInfraAction } from "../components/runInfraAction";
import { StackNav } from "../components/StackNav";
import { useInfraScope } from "../components/useInfraScope";
import { VariableSheet } from "./components/VariableSheet";

const CATEGORY_TABS: Record<InfraVariableCategory, string> = {
  [InfraVariableCategory.Terraform]: "Terraform Variables",
  [InfraVariableCategory.Environment]: "Environment Variables"
};

const VariableValue = ({ variable }: { variable: TInfraVariable }) => {
  return (
    <span className="block max-w-96 truncate font-mono text-xs">
      {variable.sensitive
        ? "••••••••••••"
        : variable.value || <span className="text-muted">Empty</span>}
    </span>
  );
};

const RowActions = ({
  label,
  onEdit,
  onDelete
}: {
  label: string;
  onEdit: () => void;
  onDelete: () => void;
}) => (
  <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <IconButton variant="ghost" size="xs" aria-label={label}>
        <MoreHorizontalIcon />
      </IconButton>
    </DropdownMenuTrigger>
    <DropdownMenuContent sideOffset={2} align="end">
      <DropdownMenuItem onClick={onEdit}>
        <PencilIcon />
        Edit
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="danger" onClick={onDelete}>
        <TrashIcon />
        Delete
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
);

// `embedded` renders the project's shared variables inside the settings page, which has its own header.
export const InfraVariablesPage = ({ embedded = false }: { embedded?: boolean }) => {
  const scope = useInfraScope();
  const { projectId, stackId } = scope;
  const { currentOrg } = useOrganization();
  const { permission } = useProjectPermission();
  const canManageEnvironment = permission.can(
    ProjectPermissionIacVariableActions.ManageEnvironment,
    ProjectPermissionSub.IacVariables
  );
  const { variables, inheritedVariables, loadError } = useInfraProject(projectId, stackId);
  const [category, setCategory] = useState(InfraVariableCategory.Terraform);
  const [variableSheet, setVariableSheet] = useState<{ variable: TInfraVariable | null } | null>(
    null
  );
  const [variableToDelete, setVariableToDelete] = useState<TInfraVariable | null>(null);

  const displayed = variables.filter((variable) => variable.category === category);
  const inherited = inheritedVariables.filter((variable) => variable.category === category);
  const isReadOnlyCategory =
    category === InfraVariableCategory.Environment && !canManageEnvironment;

  return (
    <div
      className={
        embedded ? "flex flex-col gap-5" : "mx-auto mb-6 flex w-full max-w-8xl flex-col gap-5"
      }
    >
      {!embedded && (
        <>
          <PageTitle title="Variables" />
          <StackNav />
          <PageHeader
            scope={ProjectType.InfraManager}
            icon={VariableIcon}
            title="Variables"
            description={INFRA_STACK_COPY.stackVariablesDescription}
          />
        </>
      )}
      <InfraLoadError message={loadError} />

      <Card>
        <CardHeader>
          <CardTitle>Variables</CardTitle>
          <CardDescription>
            Terraform variables set inputs your configuration declares. Environment variables are
            set in the shell that runs each plan and apply.
          </CardDescription>
          <CardAction>
            <Button variant="project" onClick={() => setVariableSheet({ variable: null })}>
              <PlusIcon />
              Add Variable
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          <Tabs
            value={category}
            onValueChange={(value) => setCategory(value as InfraVariableCategory)}
          >
            <TabsList>
              {Object.values(InfraVariableCategory).map((value) => (
                <TabsTrigger key={value} value={value}>
                  {CATEGORY_TABS[value]}
                  <span className="text-xs text-muted">
                    {variables.filter((variable) => variable.category === value).length}
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          {isReadOnlyCategory && (
            <p className="mt-3 text-sm text-muted">
              Your role can&apos;t change environment variables. They can change what a run
              executes, so only members who may read every secret in the project can set them.
            </p>
          )}
        </CardContent>
        {displayed.length === 0 ? (
          <CardContent>
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>No {CATEGORY_TABS[category].toLowerCase()}</EmptyTitle>
                <EmptyDescription>Add one to pass it to every run.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-1/4">Key</TableHead>
                <TableHead className="w-2/5">Value</TableHead>
                <TableHead>Updated</TableHead>
                <TableHead variant="action" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {displayed.map((variable) => (
                <TableRow key={variable.id}>
                  <TableCell>
                    <span className="flex flex-col gap-0.5">
                      <span className="flex items-center gap-2 font-mono text-sm">
                        {variable.key}
                        {variable.hcl && <Badge variant="neutral">HCL</Badge>}
                        {variable.sensitive && <Badge variant="neutral">Sensitive</Badge>}
                      </span>
                      {variable.description && (
                        <span className="text-xs text-muted">{variable.description}</span>
                      )}
                    </span>
                  </TableCell>
                  <TableCell>
                    <VariableValue variable={variable} />
                  </TableCell>
                  <TableCell className="text-sm text-muted">
                    {formatInfraRelativeTime(variable.updatedAt)}
                  </TableCell>
                  <TableCell variant="action">
                    {!isReadOnlyCategory && (
                      <RowActions
                        label="Open variable actions"
                        onEdit={() => setVariableSheet({ variable })}
                        onDelete={() => setVariableToDelete(variable)}
                      />
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>

      {inherited.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Shared Variables</CardTitle>
            <CardDescription>{INFRA_STACK_COPY.inheritedDescription}</CardDescription>
            <CardAction>
              <Button variant="outline" asChild>
                <Link
                  to="/organizations/$orgId/projects/infra-management/$projectId/settings"
                  params={{ orgId: currentOrg.id, projectId }}
                  search={{ selectedTab: "shared-variables" }}
                >
                  Manage
                </Link>
              </Button>
            </CardAction>
          </CardHeader>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-1/4">Key</TableHead>
                <TableHead className="w-2/5">Value</TableHead>
                <TableHead>Updated</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {inherited.map((variable) => (
                <TableRow key={variable.id}>
                  <TableCell>
                    <span className="flex flex-col gap-0.5">
                      <span className="flex items-center gap-2 font-mono text-sm">
                        <span className={variable.isOverridden ? "text-muted line-through" : ""}>
                          {variable.key}
                        </span>
                        {variable.isOverridden && <Badge variant="warning">Overridden</Badge>}
                        {variable.hcl && <Badge variant="neutral">HCL</Badge>}
                        {variable.sensitive && <Badge variant="neutral">Sensitive</Badge>}
                      </span>
                      {variable.description && (
                        <span className="text-xs text-muted">{variable.description}</span>
                      )}
                    </span>
                  </TableCell>
                  <TableCell>
                    <VariableValue variable={variable} />
                  </TableCell>
                  <TableCell className="text-sm text-muted">
                    {formatInfraRelativeTime(variable.updatedAt)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      <VariableSheet
        isOpen={Boolean(variableSheet)}
        onOpenChange={(isOpen) => !isOpen && setVariableSheet(null)}
        variable={variableSheet?.variable ?? null}
        defaultCategory={isReadOnlyCategory ? InfraVariableCategory.Terraform : category}
        canManageEnvironment={canManageEnvironment}
      />
      <ConfirmationAlertDialog
        isOpen={Boolean(variableToDelete)}
        onOpenChange={(isOpen) => !isOpen && setVariableToDelete(null)}
        title={`Delete "${variableToDelete?.key}"`}
        description="Runs stop receiving this variable. This cannot be undone."
        confirmKey={variableToDelete?.key ?? ""}
        onConfirm={() => {
          if (!variableToDelete) return;
          runInfraAction(
            infraManagerActions.deleteVariable(scope, variableToDelete.id),
            `Variable "${variableToDelete.key}" deleted`,
            "Couldn't delete the variable"
          );
          setVariableToDelete(null);
        }}
      />
    </div>
  );
};
