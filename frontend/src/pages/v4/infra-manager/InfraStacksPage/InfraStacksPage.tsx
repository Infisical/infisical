import { useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { EmptyValue, Meta } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionIacSettingsActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  formatInfraRelativeTime,
  getInfraSetupSteps,
  getInfraStackNameError,
  INFRA_STACK_COPY,
  InfraSetupStep,
  type TInfraStack
} from "@app/hooks/api/infraManager";

import { useProjectPermission } from "../../access/permissions";
import { useV4Adapter } from "../../data/adapters";
import { useGo } from "../../links";
import { InfraLoadError } from "../resources/load-error";
import { SetupChecklist } from "../resources/setup-checklist";
import { attempt, RunStatusBadge, stackHref, useInfraScope } from "../resources/shared";

const CreateStackDialog = ({
  orgId,
  projectId,
  onOpenChange
}: {
  orgId: string;
  projectId: string;
  onOpenChange: (open: boolean) => void;
}) => {
  const { actions } = useV4Adapter("infraManager");
  const go = useGo();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [creating, setCreating] = useState(false);
  const nameError = getInfraStackNameError(name.trim());

  return (
    <Dialog open onOpenChange={(open) => !creating && onOpenChange(open)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create stack</DialogTitle>
        </DialogHeader>
        <form
          id="infra-create-stack"
          onSubmit={async (event) => {
            event.preventDefault();
            setSubmitted(true);
            if (creating || nameError) return;
            setCreating(true);
            let stackId = "";
            const isCreated = await attempt(
              actions
                .createStack(projectId, { name: name.trim(), description: description.trim() })
                .then((stack) => {
                  stackId = stack.id;
                }),
              `Stack ${name.trim()} created`,
              "Couldn't create the stack"
            );
            setCreating(false);
            if (!isCreated) return;
            onOpenChange(false);
            go(stackHref(orgId, projectId, stackId, "/settings"));
          }}
        >
          <Stack gap={16}>
            <Field
              label="Name"
              description={INFRA_STACK_COPY.nameHint}
              error={submitted ? nameError : undefined}
            >
              <Input
                autoFocus
                value={name}
                maxLength={64}
                placeholder="prod"
                invalid={submitted && Boolean(nameError)}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label="Description" optional>
              <Input
                value={description}
                maxLength={512}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
          </Stack>
        </form>
        <DialogFooter>
          <Button
            variant="ghost"
            disabledReason={creating ? "The stack is being created." : undefined}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button variant="accent" type="submit" form="infra-create-stack" loading={creating}>
            Create stack
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

const stackBadges = (stack: TInfraStack) =>
  stack.isLocked ? <Badge tone="warn">Locked</Badge> : undefined;

export const InfraStacksPage = () => {
  const { orgId, projectId } = useInfraScope();
  const infraProject = useV4Adapter("infraManager").useInfraProject(projectId, null);
  const { permission } = useProjectPermission(projectId);
  const go = useGo();
  const [creating, setCreating] = useState(false);
  const { stacks, isPending, loadError } = infraProject;
  const createBlocker = permission.can(
    ProjectPermissionIacSettingsActions.Edit,
    ProjectPermissionSub.IacSettings
  )
    ? undefined
    : "Your role can't create stacks in this project.";
  // The first run belongs to a stack, so only the project's own steps are listed here.
  const setupSteps = getInfraSetupSteps(infraProject)?.filter(
    ({ step }) => step !== InfraSetupStep.FirstRun
  );
  const setupPending = Boolean(setupSteps?.some((step) => !step.isComplete));
  // While setup is unfinished its next step is the page's one primary action.
  const createButton = (
    <Button
      variant={setupPending ? "outline" : "accent"}
      icon="plus"
      disabledReason={createBlocker}
      onClick={() => setCreating(true)}
    >
      Create stack
    </Button>
  );

  const columns: DataTableColumn<TInfraStack>[] = [
    {
      id: "name",
      header: "Stack",
      primary: true,
      grow: true,
      minWidth: 220,
      text: (stack) => stack.name,
      secondary: (stack) => stack.description || undefined,
      badges: stackBadges,
      render: (stack) => (
        <RowLink link={go.link(stackHref(orgId, projectId, stack.id, "/overview"))}>
          {stack.name}
        </RowLink>
      )
    },
    {
      id: "status",
      header: "Status",
      width: 176,
      render: (stack) =>
        stack.latestRun ? (
          <RunStatusBadge run={stack.latestRun} />
        ) : (
          <Badge tone="outline">No runs</Badge>
        )
    },
    {
      id: "last-run",
      header: "Last run",
      grow: true,
      minWidth: 220,
      text: (stack) => stack.latestRun?.message ?? "",
      secondary: (stack) =>
        stack.latestRun ? formatInfraRelativeTime(stack.latestRun.createdAt) : undefined,
      render: (stack) => (stack.latestRun ? stack.latestRun.message : <EmptyValue />)
    },
    {
      id: "folder",
      header: "Folder",
      width: 240,
      render: (stack) => (
        <Meta mono truncate>
          {stack.workingDirectory || "/"}
        </Meta>
      )
    },
    {
      id: "branch",
      header: "Branch",
      width: 144,
      render: (stack) => (stack.branch ? <Meta mono>{stack.branch}</Meta> : <EmptyValue />)
    },
    { id: "engine", header: "Engine", width: 160, text: (stack) => stack.engineLabel }
  ];

  return (
    <TooltipProvider>
      <PageTitle title="Stacks" />
      <Stack gap={24}>
        <PageHeader
          title="Stacks"
          description={INFRA_STACK_COPY.listDescription}
          actions={stacks.length > 0 ? createButton : undefined}
        />
        <InfraLoadError message={loadError} />
        {setupPending && setupSteps && (
          <SetupChecklist
            orgId={orgId}
            projectId={projectId}
            steps={setupSteps}
            startRunBlocker={null}
            onStartRun={() => undefined}
          />
        )}
        {isPending ? (
          <Skeleton height={240} />
        ) : (
          <DataTable
            label="Stacks"
            rows={stacks}
            columns={columns}
            getRowId={(stack) => stack.id}
            rowLabel={(stack) => stack.name}
            stackBelow={720}
            empty={
              <EmptyState
                icon="layers"
                title={INFRA_STACK_COPY.emptyTitle}
                description={INFRA_STACK_COPY.emptyDescription}
                actions={createButton}
              />
            }
          />
        )}
      </Stack>
      {creating && (
        <CreateStackDialog orgId={orgId} projectId={projectId} onOpenChange={setCreating} />
      )}
    </TooltipProvider>
  );
};
