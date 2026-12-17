import { useEffect, useMemo, useState } from "react";
import { Controller, FormProvider, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import slugify from "@sindresorhus/slugify";
import { ChevronLeftIcon, SaveIcon } from "lucide-react";
import { z } from "zod";

import {
  Accordion,
  Button,
  Card,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  SheetClose,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@app/components/v3";
import { ProjectPermissionSub } from "@app/context";
import { ProjectType } from "@app/hooks/api/projects/types";
import { TProjectPermission } from "@app/hooks/api/roles/types";
import { slugSchema } from "@app/lib/schemas";
import { AddPoliciesButton } from "@app/pages/project/RoleDetailsBySlugPage/components/AddPoliciesButton";
import {
  GeneralPermissionPolicies,
  PermissionScope,
  TPermissionAction
} from "@app/pages/project/RoleDetailsBySlugPage/components/GeneralPermissionPolicies";
import { PermissionEmptyState } from "@app/pages/project/RoleDetailsBySlugPage/components/PermissionEmptyState";
import {
  formRolePermission2API,
  isConditionalSubjects,
  PROJECT_PERMISSION_OBJECT,
  projectRoleFormSchema,
  rolePermission2Form
} from "@app/pages/project/RoleDetailsBySlugPage/components/ProjectRoleModifySection.utils";
import { renderConditionalComponents } from "@app/pages/project/RoleDetailsBySlugPage/components/RolePermissionsSection";

export type TProjectTemplateRoleInput = {
  name: string;
  slug: string;
  permissions: TProjectPermission[];
};

type Props = {
  projectType: ProjectType;
  role?: TProjectTemplateRoleInput;
  onGoBack: () => void;
  onSubmit: (role: TProjectTemplateRoleInput) => Promise<void> | void;
  isDisabled?: boolean;
  slugLockedReason?: string;
  // "sheet" renders inside a SheetContent, with the actions in its footer; the caller owns closing it.
  layout?: "page" | "sheet";
  onDirtyChange?: (isDirty: boolean) => void;
};

const formSchema = z.object({
  slug: slugSchema(),
  name: z.string().trim().min(1),
  permissions: projectRoleFormSchema.shape.permissions
});

type TFormSchema = z.infer<typeof formSchema>;

export const ProjectTemplateEditRoleForm = ({
  onGoBack,
  onSubmit: submitRole,
  projectType,
  role,
  isDisabled,
  slugLockedReason,
  layout = "page",
  onDirtyChange
}: Props) => {
  const [openPolicies, setOpenPolicies] = useState<string[]>([]);

  const formMethods = useForm<TFormSchema>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      name: "",
      slug: "",
      permissions: {}
    }
  });

  const {
    handleSubmit,
    control,
    formState: { isDirty, isSubmitting },
    reset,
    setValue,
    getFieldState
  } = formMethods;

  useEffect(() => {
    if (role) {
      reset({ ...role, permissions: rolePermission2Form(role.permissions) });
    }
  }, [role, reset]);

  useEffect(() => {
    onDirtyChange?.(isDirty);
    return () => onDirtyChange?.(false);
  }, [isDirty, onDirtyChange]);

  const permissions = useWatch({ control, name: "permissions" });

  const hasPermissions = useMemo(
    () => Object.entries(permissions || {}).some(([key, value]) => key && value?.length > 0),
    [permissions]
  );

  const onSubmit = async (form: TFormSchema) => {
    await submitRole({ ...form, permissions: formRolePermission2API(form.permissions) });
  };

  const handleFormSubmit = handleSubmit(onSubmit, (formErrors) => {
    if (formErrors.permissions) {
      const subjectsWithErrors = Object.keys(formErrors.permissions) as ProjectPermissionSub[];
      setOpenPolicies((prev) => {
        const newOpenPolicies = new Set(prev);
        subjectsWithErrors.forEach((permissionSubject) => newOpenPolicies.add(permissionSubject));
        return Array.from(newOpenPolicies);
      });
    }
  });

  const detailFields = isDisabled ? (
    <div className="flex flex-col">
      <span className="text-lg font-medium">{role?.name}</span>
      <span className="text-muted">{role?.slug}</span>
    </div>
  ) : (
    <div className="flex w-full gap-2">
      <Controller
        control={control}
        name="name"
        render={({ field, fieldState: { error } }) => (
          <Field className="mb-0 flex-1">
            <FieldLabel>Name</FieldLabel>
            <Input
              {...field}
              onChange={(e) => {
                field.onChange(e);
                const slugState = getFieldState("slug");
                if (role || slugState.isDirty) return;
                setValue("slug", slugify(e.target.value, { lowercase: true }), {
                  shouldValidate: Boolean(slugState.error)
                });
              }}
              // A sheet focuses its first field itself, and records its opener before that for focus return.
              autoFocus={layout === "page"}
              placeholder="Role name..."
              autoComplete="off"
              name="project-template-role-name"
            />
            {error?.message && <FieldError>{error.message}</FieldError>}
          </Field>
        )}
      />
      <Controller
        control={control}
        name="slug"
        render={({ field, fieldState: { error } }) => (
          <Field className="mb-0 flex-1">
            <FieldLabel>Slug</FieldLabel>
            <Input {...field} disabled={Boolean(slugLockedReason)} placeholder="Role slug..." />
            {slugLockedReason && <FieldDescription>{slugLockedReason}</FieldDescription>}
            {error?.message && <FieldError>{error.message}</FieldError>}
          </Field>
        )}
      />
    </div>
  );

  const policies = (
    <>
      <PermissionEmptyState />
      {hasPermissions && (
        <Accordion
          type="multiple"
          value={openPolicies}
          onValueChange={setOpenPolicies}
          className="overflow-clip rounded-md border border-border bg-container"
        >
          {(Object.keys(PROJECT_PERMISSION_OBJECT) as ProjectPermissionSub[]).map((subject) => (
            <GeneralPermissionPolicies
              subject={subject}
              subjectScope={PermissionScope.Project}
              actions={PROJECT_PERMISSION_OBJECT[subject].actions as TPermissionAction[]}
              title={PROJECT_PERMISSION_OBJECT[subject].title}
              description={PROJECT_PERMISSION_OBJECT[subject].description}
              key={`project-permission-${subject}`}
              isDisabled={isDisabled}
              isOpen={openPolicies.includes(subject)}
              onPolicyAdded={() =>
                setOpenPolicies((prev) => (prev.includes(subject) ? prev : [...prev, subject]))
              }
              isConditional={isConditionalSubjects(subject)}
            >
              {renderConditionalComponents(subject, isDisabled)}
            </GeneralPermissionPolicies>
          ))}
        </Accordion>
      )}
    </>
  );

  if (layout === "sheet")
    return (
      <form onSubmit={handleFormSubmit} className="flex min-h-0 flex-1 flex-col">
        <FormProvider {...formMethods}>
          <SheetHeader className="border-b">
            <SheetTitle>{role ? role.name : "Add Role"}</SheetTitle>
            <SheetDescription>
              Projects created from this template get this role with these policies.
            </SheetDescription>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
            {detailFields}
            <div className="flex items-center justify-between">
              <span className="text-lg">Policies</span>
              {!isDisabled && <AddPoliciesButton projectType={projectType} />}
            </div>
            {policies}
          </div>
          <SheetFooter className="justify-end border-t">
            <SheetClose asChild>
              <Button variant="ghost">{isDisabled ? "Close" : "Cancel"}</Button>
            </SheetClose>
            {!isDisabled && (
              <Button
                variant="project"
                type="submit"
                isPending={isSubmitting}
                isDisabled={isSubmitting || !isDirty}
              >
                {role ? "Update Role" : "Add Role"}
              </Button>
            )}
          </SheetFooter>
        </FormProvider>
      </form>
    );

  return (
    <form onSubmit={handleFormSubmit}>
      <Card className="gap-0 p-4">
        <FormProvider {...formMethods}>
          <div className="flex items-center justify-between border-b border-border pb-2">
            <Button variant="ghost" disabled={isSubmitting} onClick={onGoBack}>
              <ChevronLeftIcon />
              {isDisabled ? "Back" : "Cancel"}
            </Button>
            {!isDisabled && (
              <div className="flex items-center gap-2">
                {isDirty && (
                  <Button
                    type="button"
                    className="mr-4 text-muted"
                    variant="ghost"
                    disabled={isSubmitting}
                    onClick={() => {
                      if (role) {
                        reset({ ...role, permissions: rolePermission2Form(role.permissions) });
                      } else {
                        onGoBack();
                      }
                    }}
                  >
                    Discard
                  </Button>
                )}
                <Button variant="project" type="submit" disabled={isSubmitting || !isDirty}>
                  <SaveIcon />
                  Save
                </Button>
                <div className="ml-2 border-l border-border pl-4">
                  <AddPoliciesButton isDisabled={isDisabled} projectType={projectType} />
                </div>
              </div>
            )}
          </div>
          <div className="mt-2 border-b border-border p-4 pt-2 first:rounded-t-md last:rounded-b-md">
            {detailFields}
          </div>
          <div className="p-4">
            <div className="mb-2 text-lg">Policies</div>
            {policies}
          </div>
        </FormProvider>
      </Card>
    </form>
  );
};
