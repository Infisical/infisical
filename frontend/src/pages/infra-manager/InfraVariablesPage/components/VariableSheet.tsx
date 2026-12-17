import { useCallback, useEffect, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import {
  Button,
  DiscardChangesAlertDialog,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  TextArea,
  Toggle
} from "@app/components/v3";
import { useDiscardChangesGuard } from "@app/hooks";
import {
  infraManagerActions,
  InfraVariableCategory,
  TInfraVariable,
  INFRA_UNMARK_SENSITIVE_ERROR,
  infraVariableKeyError
} from "@app/hooks/api/infraManager";

import { runInfraAction } from "../../components/runInfraAction";
import { useInfraScope } from "../../components/useInfraScope";

const schema = z.object({
  key: z.string().trim().min(1, "Enter a key"),
  category: z.nativeEnum(InfraVariableCategory),
  value: z.string(),
  sensitive: z.boolean(),
  hcl: z.boolean(),
  description: z.string().trim().max(200)
});
type TForm = z.infer<typeof schema>;

const CATEGORY_LABELS: Record<InfraVariableCategory, string> = {
  [InfraVariableCategory.Terraform]: "Terraform variable",
  [InfraVariableCategory.Environment]: "Environment variable"
};

const formOf = (variable: TInfraVariable | null, category: InfraVariableCategory): TForm => ({
  key: variable?.key ?? "",
  category: variable?.category ?? category,
  value: variable?.value ?? "",
  sensitive: variable?.sensitive ?? false,
  hcl: variable?.hcl ?? false,
  description: variable?.description ?? ""
});

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  variable: TInfraVariable | null;
  defaultCategory: InfraVariableCategory;
  canManageEnvironment: boolean;
};

const VariableForm = ({
  onOpenChange,
  variable,
  defaultCategory,
  canManageEnvironment,
  onRequestClose,
  onBlockingChange
}: Omit<Props, "isOpen"> & {
  onRequestClose: () => void;
  onBlockingChange: (state: { isDirty: boolean; isSubmitting: boolean }) => void;
}) => {
  const scope = useInfraScope();
  const {
    control,
    handleSubmit,
    setError,
    formState: { isDirty, isSubmitting }
  } = useForm<TForm>({
    resolver: zodResolver(schema),
    defaultValues: formOf(variable, defaultCategory)
  });
  useEffect(() => {
    onBlockingChange({ isDirty, isSubmitting });
  }, [isDirty, isSubmitting, onBlockingChange]);
  const category = useWatch({ control, name: "category" });

  const onSubmit = async (data: TForm) => {
    const keyError = infraVariableKeyError(data.category, data.key);
    if (keyError) {
      setError("key", { message: keyError });
      return;
    }
    if (variable?.sensitive && !data.sensitive && data.value === "") {
      setError("value", { message: INFRA_UNMARK_SENSITIVE_ERROR });
      return;
    }
    const isSaved = await runInfraAction(
      infraManagerActions.upsertVariable(scope, {
        id: variable?.id,
        key: data.key,
        category: data.category,
        value: data.value,
        sensitive: data.sensitive,
        hcl: data.category === InfraVariableCategory.Terraform && data.hcl,
        description: data.description
      }),
      `Variable "${data.key}" ${variable ? "updated" : "added"}`,
      "Couldn't save the variable"
    );
    if (isSaved) onOpenChange(false);
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="flex min-h-0 flex-1 flex-col">
      <SheetHeader>
        <SheetTitle>{variable ? "Edit Variable" : "Add Variable"}</SheetTitle>
        <SheetDescription>
          Variables are passed to every plan and apply in this project.
        </SheetDescription>
      </SheetHeader>
      <div className="flex min-h-0 thin-scrollbar flex-1 flex-col gap-5 overflow-y-auto p-4">
        <Controller
          control={control}
          name="category"
          render={({ field }) => (
            <Field>
              <FieldLabel htmlFor="infra-variable-category">Type</FieldLabel>
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger id="infra-variable-category" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  {Object.values(InfraVariableCategory).map((value) => (
                    <SelectItem
                      key={value}
                      value={value}
                      disabled={
                        value === InfraVariableCategory.Environment && !canManageEnvironment
                      }
                    >
                      {CATEGORY_LABELS[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {!canManageEnvironment && (
                <FieldDescription>Your role can&apos;t set environment variables.</FieldDescription>
              )}
            </Field>
          )}
        />
        <Controller
          control={control}
          name="key"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="infra-variable-key">Key</FieldLabel>
              <FieldContent>
                <Input
                  {...field}
                  id="infra-variable-key"
                  placeholder={
                    category === InfraVariableCategory.Terraform ? "instance_type" : "AWS_REGION"
                  }
                  autoComplete="off"
                  spellCheck={false}
                  isError={Boolean(fieldState.error)}
                />
                <FieldError>{fieldState.error?.message}</FieldError>
              </FieldContent>
            </Field>
          )}
        />
        <Controller
          control={control}
          name="value"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="infra-variable-value">Value</FieldLabel>
              <FieldContent>
                <TextArea {...field} id="infra-variable-value" rows={3} spellCheck={false} />
                <FieldError>{fieldState.error?.message}</FieldError>
              </FieldContent>
            </Field>
          )}
        />
        <Controller
          control={control}
          name="sensitive"
          render={({ field }) => (
            <Field orientation="horizontal">
              <FieldContent>
                <Label htmlFor="infra-variable-sensitive">Sensitive</Label>
                <FieldDescription>
                  Hidden in the dashboard and redacted from run logs.
                </FieldDescription>
              </FieldContent>
              <Toggle
                id="infra-variable-sensitive"
                variant="project"
                checked={field.value}
                onCheckedChange={field.onChange}
              />
            </Field>
          )}
        />
        {category === InfraVariableCategory.Terraform && (
          <Controller
            control={control}
            name="hcl"
            render={({ field }) => (
              <Field orientation="horizontal">
                <FieldContent>
                  <Label htmlFor="infra-variable-hcl">HCL</Label>
                  <FieldDescription>
                    Parse the value as HCL, for numbers, lists and maps.
                  </FieldDescription>
                </FieldContent>
                <Toggle
                  id="infra-variable-hcl"
                  variant="project"
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              </Field>
            )}
          />
        )}
        <Controller
          control={control}
          name="description"
          render={({ field }) => (
            <Field>
              <FieldLabel htmlFor="infra-variable-description">Description (optional)</FieldLabel>
              <FieldContent>
                <Input {...field} id="infra-variable-description" autoComplete="off" />
              </FieldContent>
            </Field>
          )}
        />
      </div>
      <SheetFooter className="justify-end border-t">
        <Button type="button" variant="ghost" onClick={onRequestClose} isDisabled={isSubmitting}>
          Cancel
        </Button>
        <Button type="submit" variant="project" isPending={isSubmitting}>
          {variable ? "Save" : "Add Variable"}
        </Button>
      </SheetFooter>
    </form>
  );
};

export const VariableSheet = ({
  isOpen,
  onOpenChange,
  variable,
  defaultCategory,
  canManageEnvironment
}: Props) => {
  const [blocking, setBlocking] = useState({ isDirty: false, isSubmitting: false });
  const close = useCallback(() => {
    setBlocking({ isDirty: false, isSubmitting: false });
    onOpenChange(false);
  }, [onOpenChange]);
  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty: blocking.isDirty, onDiscard: close });
  const requestClose = () => {
    if (!blocking.isSubmitting) requestDiscard();
  };

  return (
    <>
      <Sheet open={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : requestClose())}>
        <SheetContent>
          {isOpen && (
            <VariableForm
              key={variable?.id ?? "new"}
              onOpenChange={(open) => (open ? onOpenChange(true) : close())}
              variable={variable}
              defaultCategory={defaultCategory}
              canManageEnvironment={canManageEnvironment}
              onRequestClose={requestClose}
              onBlockingChange={setBlocking}
            />
          )}
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard This Variable?"
        description="The changes you made to this variable will be lost."
      />
    </>
  );
};
