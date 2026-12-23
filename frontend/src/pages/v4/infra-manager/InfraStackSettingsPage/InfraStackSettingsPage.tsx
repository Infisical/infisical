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
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Field, FieldGroup } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";

import { PageTitle } from "@app/components/PageTitle";
import { getInfraStackNameError, INFRA_STACK_COPY } from "@app/hooks/api/infraManager";

import { useV4Adapter } from "../../data/adapters";
import { useGo } from "../../links";
import { AwsCredentialsSettings } from "../InfraSettingsPage/aws-credentials";
import { ExecutionSettings } from "../InfraSettingsPage/execution";
import {
  RunBehaviorSettingsForm,
  StackSourceSettingsForm
} from "../InfraSettingsPage/version-control";
import { InfraLoadError } from "../resources/load-error";
import { attempt, infraHref, useInfraStack } from "../resources/shared";

const StackDetailsForm = () => {
  const { projectId, stackId, stack: ref } = useInfraStack();
  const { useInfraProject, actions } = useV4Adapter("infraManager");
  const { stack } = useInfraProject(projectId, stackId);
  const initial = { name: stack?.name ?? "", description: stack?.description ?? "" };
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const nameError = getInfraStackNameError(draft.name.trim());

  return (
    <SettingsCard
      title="Stack"
      description="How this stack is named in the project and on GitHub."
      dirty={JSON.stringify(draft) !== JSON.stringify(initial)}
      onDiscard={() => {
        setDraft(initial);
        setSubmitted(false);
      }}
      onSave={async () => {
        setSubmitted(true);
        if (nameError) throw new Error("Fix the highlighted fields, then save again.");
        await actions.updateStack(ref, {
          name: draft.name.trim(),
          description: draft.description.trim()
        });
        setSubmitted(false);
      }}
    >
      <FieldGroup>
        <Field
          label="Name"
          description={INFRA_STACK_COPY.nameHint}
          error={submitted ? nameError : undefined}
        >
          <Input
            value={draft.name}
            maxLength={64}
            invalid={submitted && Boolean(nameError)}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          />
        </Field>
        <Field label="Description" optional>
          <Input
            value={draft.description}
            maxLength={512}
            onChange={(event) => setDraft({ ...draft, description: event.target.value })}
          />
        </Field>
      </FieldGroup>
    </SettingsCard>
  );
};

const DeleteStackCard = () => {
  const { orgId, projectId, stackId, stack: ref } = useInfraStack();
  const { useInfraProject, actions } = useV4Adapter("infraManager");
  const { stack } = useInfraProject(projectId, stackId);
  const go = useGo();
  const [open, setOpen] = useState(false);
  const name = stack?.name ?? "";

  return (
    <>
      <Card
        title="Delete stack"
        description={INFRA_STACK_COPY.deleteDescription}
        action={
          <Button variant="destructive" onClick={() => setOpen(true)}>
            Delete stack
          </Button>
        }
      />
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent tone="danger" confirmText={name}>
          <AlertDialogHeader>
            <AlertDialogTitle>{INFRA_STACK_COPY.deleteTitle(name)}</AlertDialogTitle>
            <AlertDialogDescription>{INFRA_STACK_COPY.deleteDescription}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async (event) => {
                // Stays open until the delete is done, so a refusal is read with the dialog still there.
                event.preventDefault();
                const isDeleted = await attempt(
                  actions.deleteStack(ref),
                  `Stack ${name} deleted`,
                  "Couldn't delete the stack"
                );
                if (!isDeleted) return;
                setOpen(false);
                go(infraHref(orgId, projectId, "/stacks"));
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

export const InfraStackSettingsPage = () => {
  const { projectId, stackId } = useInfraStack();
  const { isPending, settingsLoadError: loadError } = useV4Adapter("infraManager").useInfraProject(
    projectId,
    stackId
  );

  let body = <Skeleton height={240} />;
  // A form built from settings that failed to load would save defaults over the real ones.
  if (loadError) body = <InfraLoadError message={loadError} />;
  // The forms read their initial values once, so they mount only after the settings have loaded.
  else if (!isPending)
    body = (
      <Stack gap={24} key={stackId}>
        <StackDetailsForm />
        <StackSourceSettingsForm />
        <ExecutionSettings />
        <AwsCredentialsSettings />
        <RunBehaviorSettingsForm />
        <DeleteStackCard />
      </Stack>
    );

  return (
    <TooltipProvider>
      <PageTitle title="Stack settings" />
      <Stack gap={24}>
        <PageHeader
          title="Settings"
          description="This stack's folder, branch, engine and run behavior. The gateway and repository are set on the project."
        />
        {body}
      </Stack>
    </TooltipProvider>
  );
};
