import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DiscardChangesAlertDialog,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  Input,
  TextArea
} from "@app/components/v3";
import { useDiscardChangesGuard } from "@app/hooks";
import { ProjectType } from "@app/hooks/api/projects/types";
import { TProjectTemplateV2, useCreateProjectTemplateV2 } from "@app/hooks/api/projectTemplatesV2";
import { slugSchema } from "@app/lib/schemas";

const formSchema = z.object({
  name: slugSchema({ min: 1, max: 64, field: "Name" }),
  description: z.string().trim().max(255)
});

type TFormData = z.infer<typeof formSchema>;

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  projectType: ProjectType;
  // Without `details`, the dialog creates a template; with them, it edits the editor's draft.
  details?: TFormData;
  onSave?: (details: TFormData) => void;
  onCreated?: (template: TProjectTemplateV2) => void;
};

type FormProps = Omit<Props, "isOpen" | "onOpenChange"> & {
  createTemplate: ReturnType<typeof useCreateProjectTemplateV2>;
  onDone: () => void;
  onDirtyChange: (isDirty: boolean) => void;
};

const ProjectTemplateV2Form = ({
  projectType,
  details,
  onSave,
  onCreated,
  createTemplate,
  onDone,
  onDirtyChange
}: FormProps) => {
  const {
    handleSubmit,
    register,
    formState: { isSubmitting, isDirty, errors }
  } = useForm<TFormData>({
    resolver: zodResolver(formSchema),
    defaultValues: details ?? { name: "", description: "" }
  });

  useEffect(() => {
    onDirtyChange(isDirty);
    return () => onDirtyChange(false);
  }, [isDirty, onDirtyChange]);

  const onFormSubmit = async (data: TFormData) => {
    if (details) {
      onSave?.(data);
      onDone();
      return;
    }

    const template = await createTemplate.mutateAsync({
      name: data.name,
      description: data.description || null,
      type: projectType
    });
    createNotification({ text: `Created project template "${template.name}"`, type: "success" });
    onDone();
    onCreated?.(template);
  };

  return (
    <form onSubmit={handleSubmit(onFormSubmit)}>
      <Field>
        <FieldLabel>Name</FieldLabel>
        <Input placeholder="my-project-template" {...register("name")} autoComplete="off" />
        <FieldDescription>Lowercase letters, numbers and hyphens.</FieldDescription>
        {errors.name?.message && <FieldError>{errors.name.message}</FieldError>}
      </Field>
      <Field className="mt-4">
        <FieldLabel>Description (optional)</FieldLabel>
        <TextArea
          className="max-h-80 min-h-40 max-w-full min-w-full"
          {...register("description")}
        />
        {errors.description?.message && <FieldError>{errors.description.message}</FieldError>}
      </Field>
      <DialogFooter className="mt-4">
        <DialogClose asChild>
          <Button variant="ghost">Cancel</Button>
        </DialogClose>
        <Button type="submit" variant="project" isPending={isSubmitting} isDisabled={isSubmitting}>
          {details ? "Update Details" : "Create Template"}
        </Button>
      </DialogFooter>
    </form>
  );
};

export const ProjectTemplateV2DetailsModal = ({ isOpen, onOpenChange, ...props }: Props) => {
  const createTemplate = useCreateProjectTemplateV2();
  const [isDirty, setIsDirty] = useState(false);
  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty, onDiscard: () => onOpenChange(false) });

  return (
    <>
      <Dialog open={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : requestDiscard())}>
        <DialogContent className="max-w-xl" isPending={createTemplate.isPending}>
          <DialogHeader>
            <DialogTitle>
              {props.details ? "Edit Template Details" : "Create Project Template"}
            </DialogTitle>
          </DialogHeader>
          <ProjectTemplateV2Form
            {...props}
            createTemplate={createTemplate}
            onDone={() => onOpenChange(false)}
            onDirtyChange={setIsDirty}
          />
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Changes?"
        description="The details you entered will be lost."
      />
    </>
  );
};
