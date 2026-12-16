import { Controller, useForm } from "react-hook-form";

import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  Input
} from "@app/components/v3";
import {
  getInfraStackNameError,
  INFRA_STACK_COPY,
  infraManagerActions,
  useInfraProject
} from "@app/hooks/api/infraManager";

import { runInfraAction } from "../../components/runInfraAction";
import { useInfraStackRef } from "../../components/useInfraScope";

type TForm = { name: string; description: string };

export const StackDetailsSection = () => {
  const ref = useInfraStackRef();
  const { stack } = useInfraProject(ref.projectId, ref.stackId);
  const {
    control,
    handleSubmit,
    reset,
    formState: { isDirty }
  } = useForm<TForm>({
    defaultValues: { name: stack?.name ?? "", description: stack?.description ?? "" }
  });

  const onSubmit = async (form: TForm) => {
    const data = { name: form.name.trim(), description: form.description.trim() };
    const isSaved = await runInfraAction(
      infraManagerActions.updateStack(ref, data),
      "Stack saved",
      "Couldn't save the stack"
    );
    if (isSaved) reset(data);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <Card>
        <CardHeader>
          <CardTitle>Stack</CardTitle>
          <CardDescription>How this stack is named in the project and on GitHub.</CardDescription>
        </CardHeader>
        <CardContent>
          <FieldGroup>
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
          </FieldGroup>
        </CardContent>
        <CardFooter className="justify-end">
          <Button type="submit" variant="project" isDisabled={!isDirty}>
            Save
          </Button>
        </CardFooter>
      </Card>
    </form>
  );
};
