import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useNavigate } from "@tanstack/react-router";
import { z } from "zod";

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldContent,
  FieldError,
  FieldLabel,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@app/components/v3";
import { useOrganization, useUser } from "@app/context";
import {
  INFRA_RUN_KIND_DESCRIPTIONS,
  INFRA_RUN_KIND_LABELS,
  infraManagerActions,
  InfraRunKind
} from "@app/hooks/api/infraManager";

import { runInfraAction } from "./runInfraAction";
import { useInfraStackRef } from "./useInfraScope";

const schema = z.object({
  message: z.string().trim().max(255),
  kind: z.nativeEnum(InfraRunKind)
});
type TForm = z.infer<typeof schema>;

type Props = { isOpen: boolean; onOpenChange: (isOpen: boolean) => void };

export const StartRunDialog = ({ isOpen, onOpenChange }: Props) => {
  const stack = useInfraStackRef();
  const { projectId, stackId } = stack;
  const { currentOrg } = useOrganization();
  const { user } = useUser();
  const navigate = useNavigate();
  const {
    control,
    handleSubmit,
    reset,
    formState: { isSubmitting }
  } = useForm<TForm>({
    resolver: zodResolver(schema),
    defaultValues: { message: "", kind: InfraRunKind.PlanAndApply }
  });

  const close = () => {
    if (isSubmitting) return;
    reset();
    onOpenChange(false);
  };

  const onSubmit = async ({ message, kind }: TForm) => {
    let run: { id: string } | undefined;
    const isStarted = await runInfraAction(
      infraManagerActions
        .startRun({
          projectId,
          stackId,
          message: message || `${INFRA_RUN_KIND_LABELS[kind]} from the dashboard`,
          kind,
          createdBy: user.email ?? user.username
        })
        .then((started) => {
          run = started;
        }),
      "Run started",
      "Couldn't start the run"
    );
    if (!isStarted || !run) return;
    reset();
    onOpenChange(false);
    navigate({
      to: "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/runs/$runId",
      params: { orgId: currentOrg.id, projectId, stackId, runId: run.id }
    });
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : close())}>
      <DialogContent className="max-w-lg">
        <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-6">
          <DialogHeader>
            <DialogTitle>Start Run</DialogTitle>
            <DialogDescription>
              Runs the latest commit on the tracked branch with the project&apos;s and this
              stack&apos;s variables.
            </DialogDescription>
          </DialogHeader>
          <Controller
            control={control}
            name="kind"
            render={({ field }) => (
              <Field>
                <FieldLabel htmlFor="infra-run-kind">Run Type</FieldLabel>
                <Select value={field.value} onValueChange={field.onChange}>
                  <SelectTrigger id="infra-run-kind" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent position="popper">
                    {Object.values(InfraRunKind).map((kind) => (
                      <SelectItem
                        key={kind}
                        value={kind}
                        description={INFRA_RUN_KIND_DESCRIPTIONS[kind]}
                      >
                        {INFRA_RUN_KIND_LABELS[kind]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
          />
          <Controller
            control={control}
            name="message"
            render={({ field, fieldState }) => (
              <Field>
                <FieldLabel htmlFor="infra-run-message">Message (optional)</FieldLabel>
                <FieldContent>
                  <Input
                    {...field}
                    id="infra-run-message"
                    placeholder="Why this run is needed"
                    autoComplete="off"
                    isError={Boolean(fieldState.error)}
                  />
                  <FieldError>{fieldState.error?.message}</FieldError>
                </FieldContent>
              </Field>
            )}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close} isDisabled={isSubmitting}>
              Cancel
            </Button>
            <Button type="submit" variant="project" isPending={isSubmitting}>
              Start Run
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
