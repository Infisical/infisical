import { HTMLAttributes, useEffect, useRef } from "react";
import { Controller, useForm } from "react-hook-form";
import { subject } from "@casl/ability";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import { Button, Combobox } from "@app/components/v3";
import {
  ProjectPermissionActions,
  ProjectPermissionSub,
  useProject,
  useProjectPermission
} from "@app/context";
import { ProjectPermissionSecretActions } from "@app/context/ProjectPermissionContext/types";
import { useCreateWsTag, useGetWsTags, useUpdateSecretV3 } from "@app/hooks/api";
import { SecretType, WsTag } from "@app/hooks/api/types";
import { slugSchema } from "@app/lib/schemas";

import {
  getChangeRequestId,
  useNotifyChangeRequestSubmitted
} from "../../useNotifyChangeRequestSubmitted";
import { AnnotationPopoverHeader } from "./AnnotationPopoverHeader";

const formSchema = z.object({
  tags: z.array(z.object({ label: z.string(), value: z.string() })).default([])
});

type TFormSchema = z.infer<typeof formSchema>;

type Props = {
  tags?: WsTag[];
  secretKey: string;
  environment: string;
  secretPath: string;
  onClose?: () => void;
  onSaved?: (isEmpty: boolean) => void;
  isBatchMode?: boolean;
  onTagsChange?: (tags: { id: string; slug: string }[]) => void;
  onBatchSave?: () => void;
  isBatchSavePending?: boolean;
  dragHandleProps?: HTMLAttributes<HTMLDivElement>;
};

export const SecretTagForm = ({
  tags,
  secretKey,
  environment,
  secretPath,
  onClose,
  onSaved,
  isBatchMode,
  onTagsChange,
  onBatchSave,
  isBatchSavePending,
  dragHandleProps
}: Props) => {
  const notifyChangeRequestSubmitted = useNotifyChangeRequestSubmitted(secretPath);
  const { projectId } = useProject();
  const { mutateAsync: updateSecretV3, isPending } = useUpdateSecretV3();
  const { mutateAsync: createWsTag } = useCreateWsTag();

  const { permission } = useProjectPermission();
  const canAddTags = permission.can(ProjectPermissionActions.Create, ProjectPermissionSub.Tags);
  const canEditSecret = permission.can(
    ProjectPermissionSecretActions.Edit,
    subject(ProjectPermissionSub.Secrets, {
      environment,
      secretPath,
      secretName: secretKey,
      secretTags: tags?.map((tag) => tag.slug) ?? ["*"]
    })
  );
  const { data: projectTags, isPending: isTagsLoading } = useGetWsTags(projectId);

  const {
    handleSubmit,
    control,
    setValue,
    getValues,
    watch,
    formState: { isDirty }
  } = useForm<TFormSchema>({
    defaultValues: {
      tags: tags?.map((tag) => ({ label: tag.slug, value: tag.id })) ?? []
    },
    resolver: zodResolver(formSchema)
  });

  const handleCreateTag = async (inputValue: string) => {
    const parsedSlug = slugSchema().safeParse(inputValue);
    if (!parsedSlug.success) return;

    const newTag = await createWsTag({
      projectId,
      tagSlug: parsedSlug.data,
      tagColor: ""
    });
    const currentTags = getValues("tags");
    setValue("tags", [...currentTags, { label: newTag.slug, value: newTag.id }], {
      shouldDirty: true
    });
  };

  // In batch mode, debounce tag changes to parent form
  const watchedTags = watch("tags");
  const debounceTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const isInitialRenderRef = useRef(true);

  useEffect(() => {
    if (!isBatchMode) return () => {};

    if (debounceTimer.current) clearTimeout(debounceTimer.current);

    if (isInitialRenderRef.current) {
      isInitialRenderRef.current = false;
      return () => {};
    }

    debounceTimer.current = setTimeout(() => {
      onTagsChange?.(watchedTags.map((t) => ({ id: t.value, slug: t.label })));
    }, 500);

    return () => {
      if (debounceTimer.current) clearTimeout(debounceTimer.current);
    };
  }, [isBatchMode, watchedTags, onTagsChange]);

  const onSubmit = async (data: TFormSchema) => {
    const result = await updateSecretV3({
      environment,
      projectId,
      secretPath,
      secretKey,
      type: SecretType.Shared,
      tagIds: data.tags.map((tag) => tag.value)
    });

    if ("approval" in result) {
      notifyChangeRequestSubmitted([environment], "Requested change has been sent for review", [
        getChangeRequestId(result)
      ]);
    } else {
      createNotification({
        type: "success",
        text: "Successfully updated tags"
      });
    }
    onSaved?.(data.tags.length === 0);
    onClose?.();
  };

  if (isBatchMode) {
    return (
      <div className="space-y-3">
        <AnnotationPopoverHeader title="Tags" dragHandleProps={dragHandleProps} />
        <Controller
          name="tags"
          control={control}
          render={({ field }) => (
            <Combobox
              multiple
              searchAriaLabel="Search tags"
              getOptionValue={(option) => option.value}
              getOptionLabel={(option) => option.label}
              emptyMessage={(inputValue) =>
                inputValue && !slugSchema().safeParse(inputValue).success
                  ? "Tag must be slug-friendly"
                  : "No tags match search"
              }
              isDisabled={!canEditSecret || isBatchSavePending}
              isLoading={isTagsLoading}
              placeholder="Select or create tags..."
              options={projectTags?.map((tag) => ({ label: tag.slug, value: tag.id }))}
              value={field.value}
              onValueChange={field.onChange}
              creation={{
                onCreate: handleCreateTag,
                isDisabled: !canAddTags,
                isValid: (inputValue) => slugSchema().safeParse(inputValue).success,
                isDuplicate: (inputValue, option) => option.label === inputValue
              }}
            />
          )}
        />
        {!canEditSecret && (
          <p className="text-xs text-muted">
            You do not have permission to edit tags on this secret.
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="xs" type="button" onClick={onClose}>
            Close
          </Button>
          {onBatchSave && canEditSecret && (
            <Button
              variant="project"
              size="xs"
              type="button"
              isDisabled={isBatchSavePending}
              isPending={isBatchSavePending}
              onClick={() => {
                onTagsChange?.(watchedTags.map((t) => ({ id: t.value, slug: t.label })));
                onBatchSave();
              }}
            >
              Save Tags
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)} className="space-y-3">
      <AnnotationPopoverHeader title="Tags" dragHandleProps={dragHandleProps} />
      <Controller
        name="tags"
        control={control}
        render={({ field }) => (
          <Combobox
            multiple
            searchAriaLabel="Search tags"
            getOptionValue={(option) => option.value}
            getOptionLabel={(option) => option.label}
            emptyMessage={(inputValue) =>
              inputValue && !slugSchema().safeParse(inputValue).success
                ? "Tag must be slug-friendly"
                : "No tags match search"
            }
            isDisabled={!canEditSecret}
            isLoading={isTagsLoading}
            placeholder="Select or create tags..."
            options={projectTags?.map((tag) => ({ label: tag.slug, value: tag.id }))}
            value={field.value}
            onValueChange={field.onChange}
            creation={{
              onCreate: handleCreateTag,
              isDisabled: !canAddTags,
              isValid: (inputValue) => slugSchema().safeParse(inputValue).success,
              isDuplicate: (inputValue, option) => option.label === inputValue
            }}
          />
        )}
      />
      {!canEditSecret && (
        <p className="text-xs text-muted">
          You do not have permission to edit tags on this secret.
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="xs" type="button" onClick={onClose}>
          Close
        </Button>
        {canEditSecret && (
          <Button
            variant="project"
            size="xs"
            type="submit"
            isDisabled={!isDirty || isPending}
            isPending={isPending}
          >
            Save Tags
          </Button>
        )}
      </div>
    </form>
  );
};
