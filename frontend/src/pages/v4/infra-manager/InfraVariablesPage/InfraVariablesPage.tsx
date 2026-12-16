import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Meta } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionIacVariableActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  formatInfraRelativeTime,
  INFRA_STACK_COPY,
  InfraVariableCategory,
  type TInfraInheritedVariable,
  type TInfraVariable
} from "@app/hooks/api/infraManager";

import { useProjectPermission } from "../../access/permissions";
import { useV4Adapter } from "../../data/adapters";
import { useGo } from "../../links";
import { InfraLoadError } from "../resources/load-error";
import { attempt, infraHref, useInfraScope, useStackHeader } from "../resources/shared";
import { VariableSheet } from "../resources/variable-sheet";

const ENVIRONMENT_RESTRICTED =
  "Your role can't change environment variables. They can change what a run executes.";

const variableValue = (variable: TInfraVariable) =>
  variable.sensitive ? "••••••••••••" : variable.value;

const variableBadges = (variable: TInfraVariable) => (
  <>
    {variable.hcl && <Badge tone="outline">HCL</Badge>}
    {variable.sensitive && <Badge tone="warn">Sensitive</Badge>}
  </>
);

const inheritedBadges = (variable: TInfraVariable) => (
  <>
    {(variable as TInfraInheritedVariable).isOverridden && <Badge tone="warn">Overridden</Badge>}
    {variableBadges(variable)}
  </>
);

// `embedded` renders the project's shared variables inside the settings page, which has its own header.
export const InfraVariablesPage = ({ embedded = false }: { embedded?: boolean }) => {
  const { orgId, projectId, stackId } = useInfraScope();
  const go = useGo();
  const scope = { projectId, stackId };
  const { useInfraProject, actions } = useV4Adapter("infraManager");
  const { variables, inheritedVariables, loadError } = useInfraProject(projectId, stackId);
  const { permission } = useProjectPermission(projectId);
  const canManageEnvironment = permission.can(
    ProjectPermissionIacVariableActions.ManageEnvironment,
    ProjectPermissionSub.IacVariables
  );
  const lockedReason = (variable: TInfraVariable) =>
    variable.category === InfraVariableCategory.Environment && !canManageEnvironment
      ? ENVIRONMENT_RESTRICTED
      : undefined;
  const stackHeader = useStackHeader();
  const [variableSheet, setVariableSheet] = useState<{ variable?: TInfraVariable }>();
  const [deleting, setDeleting] = useState<TInfraVariable>();

  const variableColumns: DataTableColumn<TInfraVariable>[] = [
    {
      id: "key",
      header: "Key",
      primary: true,
      mono: true,
      width: 320,
      text: (variable) => variable.key,
      secondary: (variable) => variable.description || undefined,
      badges: variableBadges
    },
    {
      id: "category",
      header: "Category",
      width: 144,
      render: (variable) => (
        <Badge tone="soft">
          {variable.category === InfraVariableCategory.Terraform ? "Terraform" : "Environment"}
        </Badge>
      )
    },
    {
      id: "value",
      header: "Value",
      grow: true,
      minWidth: 280,
      render: (variable) => (
        <Meta mono truncate>
          {variableValue(variable)}
        </Meta>
      )
    },
    {
      id: "updated",
      header: "Updated",
      width: 120,
      text: (variable) => formatInfraRelativeTime(variable.updatedAt)
    }
  ];
  const variableActions: DataTableRowActions<TInfraVariable> = {
    menuLabel: "Variable options",
    inline: [
      {
        label: "Edit variable",
        icon: "pencil",
        disabledReason: lockedReason,
        onSelect: (variable) => setVariableSheet({ variable })
      }
    ],
    renderMenu: (variable) => (
      <DropdownMenuItem
        variant="destructive"
        disabledReason={lockedReason(variable)}
        onSelect={() => setDeleting(variable)}
      >
        <Icon name="trash" />
        Delete variable
      </DropdownMenuItem>
    )
  };

  return (
    <TooltipProvider>
      {!embedded && <PageTitle title="Variables" />}
      <Stack gap={24}>
        {embedded ? (
          <div>
            <Button variant="accent" icon="plus" onClick={() => setVariableSheet({})}>
              Add variable
            </Button>
          </div>
        ) : (
          <PageHeader
            {...stackHeader}
            title="Variables"
            description={INFRA_STACK_COPY.stackVariablesDescription}
            actions={
              <Button variant="accent" icon="plus" onClick={() => setVariableSheet({})}>
                Add variable
              </Button>
            }
          />
        )}
        <InfraLoadError message={loadError} />
        <DataTable
          label="Variables"
          rows={variables}
          columns={variableColumns}
          getRowId={(variable) => variable.id}
          rowLabel={(variable) => variable.key}
          rowActions={variableActions}
          stackBelow={720}
          empty={
            <EmptyState
              icon="braces"
              title="No variables yet"
              description="Add the Terraform and environment variables your runs need."
              actions={
                <Button variant="accent" icon="plus" onClick={() => setVariableSheet({})}>
                  Add variable
                </Button>
              }
            />
          }
        />
        {inheritedVariables.length > 0 && (
          <Card
            title="Shared variables"
            description={INFRA_STACK_COPY.inheritedDescription}
            action={
              <Button
                variant="outline"
                onClick={() =>
                  go(infraHref(orgId, projectId, "/settings?selectedTab=tab-shared-variables"))
                }
              >
                Manage
              </Button>
            }
            flush
          >
            <DataTable
              label="Shared variables"
              rows={inheritedVariables}
              columns={[
                {
                  ...variableColumns[0],
                  badges: inheritedBadges
                },
                ...variableColumns.slice(1)
              ]}
              getRowId={(variable) => variable.id}
              rowLabel={(variable) => variable.key}
              stackBelow={720}
            />
          </Card>
        )}
      </Stack>
      {variableSheet && (
        <VariableSheet
          scope={scope}
          variable={variableSheet.variable}
          canManageEnvironment={canManageEnvironment}
          takenKeys={variables
            .filter((variable) => variable.id !== variableSheet.variable?.id)
            .map((variable) => `${variable.category}:${variable.key}`)}
          onOpenChange={(open) => !open && setVariableSheet(undefined)}
        />
      )}
      <AlertDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => !open && setDeleting(undefined)}
      >
        <AlertDialogContent tone="danger">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Delete ${deleting?.key ?? ""}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              Runs started after this no longer receive the variable.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!deleting) return;
                attempt(
                  actions.deleteVariable(scope, deleting.id),
                  `${deleting.key} deleted`,
                  `Couldn't delete ${deleting.key}`
                );
                setDeleting(undefined);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  );
};
