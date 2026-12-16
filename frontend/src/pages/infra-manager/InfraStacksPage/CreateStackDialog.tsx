import { Controller, useForm } from "react-hook-form";
import { useNavigate } from "@tanstack/react-router";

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
  FieldDescription,
  FieldError,
  FieldLabel,
  Input
} from "@app/components/v3";
import { useOrganization, useProject } from "@app/context";
import {
  getInfraStackNameError,
  INFRA_STACK_COPY,
  infraManagerActions
} from "@app/hooks/api/infraManager";

import { runInfraAction } from "../components/runInfraAction";

type TForm = { name: string; description: string };

type Props = { isOpen: boolean; onOpenChange: (isOpen: boolean) => void };

export const CreateStackDialog = ({ isOpen, onOpenChange }: Props) => {
  const { projectId } = useProject();
  const { currentOrg } = useOrganization();
  const navigate = useNavigate();
  const {
    control,
    handleSubmit,
    reset,
    formState: { isSubmitting }
  } = useForm<TForm>({ defaultValues: { name: "", description: "" } });

  const close = () => {
    reset();
    onOpenChange(false);
  };

  const onSubmit = async ({ name, description }: TForm) => {
    let stackId = "";
    const isCreated = await runInfraAction(
      infraManagerActions
        .createStack(projectId, { name: name.trim(), description: description.trim() })
        .then((stack) => {
          stackId = stack.id;
        }),
      undefined,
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
    <Dialog open={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : close())}>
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
            rules={{ validate: (value) => getInfraStackNameError(value.trim()) ?? true }}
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
            rules={{ maxLength: { value: 512, message: "Use 512 characters or fewer" } }}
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
            <Button type="button" variant="outline" onClick={close} isDisabled={isSubmitting}>
              Cancel
            </Button>
            <Button type="submit" variant="project" isPending={isSubmitting}>
              Create Stack
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
