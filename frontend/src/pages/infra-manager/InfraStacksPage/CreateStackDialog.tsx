import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useNavigate } from "@tanstack/react-router";

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DiscardChangesAlertDialog,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input
} from "@app/components/v3";
import { useOrganization, useProject } from "@app/context";
import { useDiscardChangesGuard } from "@app/hooks";
import { INFRA_STACK_COPY, infraManagerActions } from "@app/hooks/api/infraManager";

import { runInfraAction } from "../components/runInfraAction";
import { stackDetailsSchema, TStackDetailsForm } from "../components/stackFormSchemas";

type Props = { isOpen: boolean; onOpenChange: (isOpen: boolean) => void };

export const CreateStackDialog = ({ isOpen, onOpenChange }: Props) => {
  const { projectId } = useProject();
  const { currentOrg } = useOrganization();
  const navigate = useNavigate();
  const {
    control,
    handleSubmit,
    reset,
    formState: { isSubmitting, isDirty }
  } = useForm<TStackDetailsForm>({
    resolver: zodResolver(stackDetailsSchema),
    defaultValues: { name: "", description: "" }
  });

  const close = () => {
    reset();
    onOpenChange(false);
  };
  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty, onDiscard: close });

  const onSubmit = async ({ name, description }: TStackDetailsForm) => {
    let stackId = "";
    const isCreated = await runInfraAction(
      infraManagerActions.createStack(projectId, { name, description }).then((stack) => {
        stackId = stack.id;
      }),
      `Stack ${name} created`,
      "Couldn't create the stack"
    );
    if (!isCreated) return;
    close();
    navigate({
      to: "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/overview",
      params: { orgId: currentOrg.id, projectId, stackId }
    });
  };

  return (
    <>
      <Dialog open={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : requestDiscard())}>
        <DialogContent className="max-w-lg" isPending={isSubmitting}>
          <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-6">
            <DialogHeader>
              <DialogTitle>Create Stack</DialogTitle>
              <DialogDescription>
                A stack starts with no state. Next you choose its folder, branch and engine.
              </DialogDescription>
            </DialogHeader>
            <Controller
              control={control}
              name="name"
              render={({ field, fieldState }) => (
                <Field>
                  <FieldLabel htmlFor="infra-stack-name">Name</FieldLabel>
                  <FieldContent>
                    <Input
                      {...field}
                      id="infra-stack-name"
                      placeholder="staging"
                      autoComplete="off"
                      spellCheck={false}
                      isError={Boolean(fieldState.error)}
                    />
                    <FieldDescription>{INFRA_STACK_COPY.nameHint}</FieldDescription>
                    <FieldError>{fieldState.error?.message}</FieldError>
                  </FieldContent>
                </Field>
              )}
            />
            <Controller
              control={control}
              name="description"
              render={({ field, fieldState }) => (
                <Field>
                  <FieldLabel htmlFor="infra-stack-description">Description (optional)</FieldLabel>
                  <FieldContent>
                    <Input
                      {...field}
                      id="infra-stack-description"
                      autoComplete="off"
                      isError={Boolean(fieldState.error)}
                    />
                    <FieldError>{fieldState.error?.message}</FieldError>
                  </FieldContent>
                </Field>
              )}
            />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={requestDiscard}
                isDisabled={isSubmitting}
              >
                Cancel
              </Button>
              <Button type="submit" variant="project" isPending={isSubmitting}>
                Create Stack
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Stack?"
        description="The name and description you entered will be lost."
      />
    </>
  );
};
