import { Controller, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import {
  Button,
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
import { useProject } from "@app/context";
import {
  infraManagerActions,
  InfraVariableCategory,
  InfraVariableSource,
  TInfraVariable
} from "@app/hooks/api/infraManager";

const schema = z
  .object({
    key: z
      .string()
      .trim()
      .min(1, "Enter a key")
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Use letters, numbers and underscores only"),
    category: z.nativeEnum(InfraVariableCategory),
    source: z.nativeEnum(InfraVariableSource),
    value: z.string(),
    sensitive: z.boolean(),
    hcl: z.boolean(),
    description: z.string().trim().max(200),
    projectName: z.string().trim(),
    environment: z.string().trim(),
    secretPath: z.string().trim(),
    secretKey: z.string().trim()
  })
  .superRefine((data, ctx) => {
    if (data.source !== InfraVariableSource.InfisicalSecret) return;
    (["projectName", "environment", "secretPath", "secretKey"] as const).forEach((name) => {
      if (!data[name]) ctx.addIssue({ code: "custom", path: [name], message: "Required" });
    });
  });
type TForm = z.infer<typeof schema>;

const CATEGORY_LABELS: Record<InfraVariableCategory, string> = {
  [InfraVariableCategory.Terraform]: "Terraform variable",
  [InfraVariableCategory.Environment]: "Environment variable"
};

const formOf = (variable: TInfraVariable | null, category: InfraVariableCategory): TForm => ({
  key: variable?.key ?? "",
  category: variable?.category ?? category,
  source: variable?.source ?? InfraVariableSource.Static,
  value: variable?.value ?? "",
  sensitive: variable?.sensitive ?? false,
  hcl: variable?.hcl ?? false,
  description: variable?.description ?? "",
  projectName: variable?.secretRef?.projectName ?? "",
  environment: variable?.secretRef?.environment ?? "",
  secretPath: variable?.secretRef?.secretPath ?? "/",
  secretKey: variable?.secretRef?.secretKey ?? ""
});

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  variable: TInfraVariable | null;
  defaultCategory: InfraVariableCategory;
};

const VariableForm = ({ onOpenChange, variable, defaultCategory }: Omit<Props, "isOpen">) => {
  const { projectId } = useProject();
  const { control, handleSubmit } = useForm<TForm>({
    resolver: zodResolver(schema),
    defaultValues: formOf(variable, defaultCategory)
  });
  const source = useWatch({ control, name: "source" });
  const category = useWatch({ control, name: "category" });
  const isSecret = source === InfraVariableSource.InfisicalSecret;

  const onSubmit = (data: TForm) => {
    infraManagerActions.upsertVariable(projectId, {
      id: variable?.id,
      key: data.key,
      category: data.category,
      source: data.source,
      value: isSecret ? "" : data.value,
      sensitive: isSecret || data.sensitive,
      hcl: data.category === InfraVariableCategory.Terraform && !isSecret && data.hcl,
      description: data.description,
      secretRef: isSecret
        ? {
            projectName: data.projectName,
            environment: data.environment,
            secretPath: data.secretPath,
            secretKey: data.secretKey
          }
        : undefined
    });
    createNotification({
      text: `Variable "${data.key}" ${variable ? "updated" : "added"}`,
      type: "success"
    });
    onOpenChange(false);
  };

  const textField = (
    name: "projectName" | "environment" | "secretPath" | "secretKey",
    label: string,
    placeholder: string
  ) => (
    <Controller
      control={control}
      name={name}
      render={({ field, fieldState }) => (
        <Field>
          <FieldLabel htmlFor={`infra-variable-${name}`}>{label}</FieldLabel>
          <FieldContent>
            <Input
              {...field}
              id={`infra-variable-${name}`}
              placeholder={placeholder}
              autoComplete="off"
              isError={Boolean(fieldState.error)}
            />
            <FieldError>{fieldState.error?.message}</FieldError>
          </FieldContent>
        </Field>
      )}
    />
  );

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
                    <SelectItem key={value} value={value}>
                      {CATEGORY_LABELS[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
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
          name="source"
          render={({ field }) => (
            <Field>
              <FieldLabel htmlFor="infra-variable-source">Value Source</FieldLabel>
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger id="infra-variable-source" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper">
                  <SelectItem
                    value={InfraVariableSource.Static}
                    description="A value stored with this project."
                  >
                    Static value
                  </SelectItem>
                  <SelectItem
                    value={InfraVariableSource.InfisicalSecret}
                    description="Read from Secrets Management at the start of each run."
                  >
                    Infisical secret
                  </SelectItem>
                </SelectContent>
              </Select>
            </Field>
          )}
        />
        {isSecret ? (
          <>
            {textField("projectName", "Secrets Project", "backend-services")}
            <div className="grid grid-cols-2 gap-4">
              {textField("environment", "Environment", "prod")}
              {textField("secretPath", "Secret Path", "/database")}
            </div>
            {textField("secretKey", "Secret Key", "DB_PASSWORD")}
          </>
        ) : (
          <>
            <Controller
              control={control}
              name="value"
              render={({ field }) => (
                <Field>
                  <FieldLabel htmlFor="infra-variable-value">Value</FieldLabel>
                  <FieldContent>
                    <TextArea {...field} id="infra-variable-value" rows={3} spellCheck={false} />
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
          </>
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
        <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button type="submit" variant="project">
          {variable ? "Save" : "Add Variable"}
        </Button>
      </SheetFooter>
    </form>
  );
};

export const VariableSheet = ({ isOpen, onOpenChange, variable, defaultCategory }: Props) => (
  <Sheet open={isOpen} onOpenChange={onOpenChange}>
    <SheetContent>
      {isOpen && (
        <VariableForm
          key={variable?.id ?? "new"}
          onOpenChange={onOpenChange}
          variable={variable}
          defaultCategory={defaultCategory}
        />
      )}
    </SheetContent>
  </Sheet>
);
