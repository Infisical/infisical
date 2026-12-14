import { useMemo, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { subject } from "@casl/ability";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import {
  Button,
  Combobox,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  Toggle
} from "@app/components/v3";
import {
  ProjectPermissionActions,
  ProjectPermissionSub,
  useProjectPermission,
  useServerConfig
} from "@app/context";
import { ProjectPermissionSecretActions } from "@app/context/ProjectPermissionContext/types";
import { useCreateWsTag, useGetWsTags, useUpdateSecretBatch } from "@app/hooks/api";
import { ProjectEnv } from "@app/hooks/api/projects/types";
import { SecretType, SecretV3RawSanitized } from "@app/hooks/api/secrets/types";
import { slugSchema } from "@app/lib/schemas";

import { chunkByCount } from "../../../SecretDropzone/parseNestedJson";
import { BulkSelectionTable } from "../BulkSelectionTable";

const formSchema = z.object({
  tags: z
    .array(z.object({ label: z.string(), value: z.string() }))
    .min(1, "Select at least one tag"),
  isReplaceMode: z.boolean().default(false)
});

type TFormSchema = z.infer<typeof formSchema>;

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  projectId: string;
  secretPath: string;
  secrets: Record<string, Record<string, SecretV3RawSanitized>>;
  environments: ProjectEnv[];
  visibleEnvs: ProjectEnv[];
  onComplete: () => void;
};

type ContentProps = Omit<Props, "isOpen" | "onOpenChange"> & {
  onClose: () => void;
};

const BulkTagDialogContent = ({
  projectId,
  secretPath,
  secrets,
  environments,
  visibleEnvs,
  onComplete,
  onClose
}: ContentProps) => {
  const { permission } = useProjectPermission();
  const {
    config: { maxSecretsPerBatchRequest }
  } = useServerConfig();
  const { mutateAsync: updateSecretBatch } = useUpdateSecretBatch();
  const { mutateAsync: createWsTag } = useCreateWsTag();

  const canReadTags = permission.can(ProjectPermissionActions.Read, ProjectPermissionSub.Tags);
  const canAddTags = permission.can(ProjectPermissionActions.Create, ProjectPermissionSub.Tags);

  const { data: projectTags, isPending: isTagsLoading } = useGetWsTags(
    canReadTags ? projectId : ""
  );

  const [isSubmitting, setIsSubmitting] = useState(false);

  const {
    handleSubmit,
    control,
    setValue,
    getValues,
    watch,
    formState: { isValid }
  } = useForm<TFormSchema>({
    defaultValues: {
      tags: [],
      isReplaceMode: false
    },
    resolver: zodResolver(formSchema)
  });

  const isReplaceMode = watch("isReplaceMode");

  const selectedResources = useMemo(
    () =>
      Object.entries(secrets).map(([name, envRecord]) => ({
        type: "secret" as const,
        name,
        envSlugs: new Set(Object.keys(envRecord))
      })),
    [secrets]
  );

  const tagOptions = useMemo(
    () => projectTags?.map((tag) => ({ label: tag.slug, value: tag.id })),
    [projectTags]
  );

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
      shouldDirty: true,
      shouldValidate: true
    });
  };

  const onSubmit = async (data: TFormSchema) => {
    setIsSubmitting(true);

    try {
      const selectedTagIds = data.tags.map((t) => t.value);

      // Group secrets by environment
      const secretsByEnv = Object.values(secrets).reduce<Record<string, SecretV3RawSanitized[]>>(
        (acc, secretRecord) => {
          Object.entries(secretRecord).forEach(([envSlug, secret]) => {
            const canEditSecret = permission.can(
              ProjectPermissionSecretActions.Edit,
              subject(ProjectPermissionSub.Secrets, {
                environment: envSlug,
                secretPath,
                secretName: secret.key,
                secretTags: (secret.tags || []).map((t) => t.slug)
              })
            );
            if (!canEditSecret) return;

            if (!acc[envSlug]) acc[envSlug] = [];
            acc[envSlug].push(secret);
          });
          return acc;
        },
        {}
      );

      const envSlugs = Object.keys(secretsByEnv);

      if (envSlugs.length === 0) {
        createNotification({
          type: "info",
          text: "You don't have access to tag the selected secrets"
        });
        return;
      }

      let hasApprovalRequest = false;
      let hasDirectUpdate = false;

      const results = await Promise.allSettled(
        envSlugs.map(async (envSlug) => {
          const envSecrets = secretsByEnv[envSlug];

          const secretUpdates = envSecrets.map((secret) => {
            let tagIds: string[];
            if (data.isReplaceMode) {
              tagIds = selectedTagIds;
            } else {
              const existingTagIds = (secret.tags || []).map((t) => t.id);
              tagIds = [...new Set([...existingTagIds, ...selectedTagIds])];
            }

            return {
              secretKey: secret.key,
              type: SecretType.Shared,
              tagIds
            };
          });

          for (const chunk of chunkByCount(secretUpdates, maxSecretsPerBatchRequest)) {
            // eslint-disable-next-line no-await-in-loop
            const result = await updateSecretBatch({
              projectId,
              environment: envSlug,
              secretPath,
              secrets: chunk
            });

            if (result && "approval" in result) {
              hasApprovalRequest = true;
            } else {
              hasDirectUpdate = true;
            }
          }

          return { environment: envSlug };
        })
      );

      const allSucceeded = results.every((r) => r.status === "fulfilled");
      const someSucceeded = results.some((r) => r.status === "fulfilled");

      const failedEnvs = environments
        .filter(
          (env) =>
            !results.some((r) => r.status === "fulfilled" && r.value.environment === env.slug)
        )
        .filter((env) => secretsByEnv[env.slug])
        .map((env) => env.name);

      if (allSucceeded) {
        onClose();
        onComplete();
        if (hasDirectUpdate && hasApprovalRequest) {
          createNotification({
            type: "info",
            text: "Tags updated and an approval request was generated for protected environments"
          });
        } else if (hasApprovalRequest) {
          createNotification({
            type: "info",
            text: "An approval request has been generated for the tag changes"
          });
        } else {
          createNotification({
            type: "success",
            text: "Successfully updated tags on selected secrets"
          });
        }
      } else if (someSucceeded) {
        createNotification({
          type: "warning",
          text: `Tag update partially completed. The following environments could not be processed: ${failedEnvs.join(", ")}.`
        });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const selectedSecretCount = Object.keys(secrets).length;

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-6"
      onSubmit={handleSubmit(onSubmit)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.preventDefault();
      }}
    >
      <DialogHeader>
        <DialogTitle>Bulk Tag Secrets</DialogTitle>
        <DialogDescription>
          Apply tags to {selectedSecretCount} selected secret{selectedSecretCount !== 1 ? "s" : ""}{" "}
          {visibleEnvs.length === 1
            ? `in ${visibleEnvs[0].name}.`
            : "in each environment marked Tag below."}
        </DialogDescription>
      </DialogHeader>
      {selectedResources.length > 0 && (
        <BulkSelectionTable action="tag" items={selectedResources} environments={visibleEnvs} />
      )}

      <div className="flex shrink-0 flex-col gap-4">
        <Field>
          <FieldLabel htmlFor="bulk-tag-select">Tags</FieldLabel>
          <FieldContent>
            <Controller
              name="tags"
              control={control}
              render={({ field }) => (
                <Combobox
                  id="bulk-tag-select"
                  multiple
                  emptyMessage={(inputValue) =>
                    inputValue && !slugSchema().safeParse(inputValue).success
                      ? "Tag must be slug-friendly"
                      : "No tags match search"
                  }
                  isLoading={isTagsLoading}
                  placeholder="Select or create tags..."
                  options={tagOptions}
                  value={field.value}
                  onValueChange={field.onChange}
                  getOptionValue={(option) => option.value}
                  getOptionLabel={(option) => option.label}
                  creation={
                    canAddTags
                      ? {
                          onCreate: handleCreateTag,
                          isValid: (inputValue) =>
                            slugSchema().safeParse(inputValue).success &&
                            !projectTags?.map((tag) => tag.slug).includes(inputValue),
                          formatLabel: (inputValue) => {
                            if (!slugSchema().safeParse(inputValue).success)
                              return "Tag must be slug-friendly";
                            if (projectTags?.some((tag) => tag.slug === inputValue))
                              return "Tag already exists";
                            return `Create "${inputValue}"`;
                          }
                        }
                      : undefined
                  }
                />
              )}
            />
          </FieldContent>
        </Field>
        <Field>
          <div className="flex items-center gap-3">
            <Controller
              name="isReplaceMode"
              control={control}
              render={({ field }) => (
                <Toggle
                  variant="project"
                  id="replace-tags-toggle"
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              )}
            />
            <FieldLabel htmlFor="replace-tags-toggle" className="mb-0 cursor-pointer">
              Replace existing tags
            </FieldLabel>
          </div>
          <FieldDescription>
            {isReplaceMode
              ? "All existing tags on selected secrets will be removed and replaced with the tags selected above."
              : "Selected tags will be added to each secret, keeping any existing tags."}
          </FieldDescription>
        </Field>
      </div>
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="ghost" size="sm">
            Cancel
          </Button>
        </DialogClose>
        <Button
          type="submit"
          variant="project"
          size="sm"
          isPending={isSubmitting}
          isDisabled={!isValid}
        >
          Apply Tags
        </Button>
      </DialogFooter>
    </form>
  );
};

export const BulkTagDialog = ({ isOpen, onOpenChange, ...contentProps }: Props) => {
  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      {isOpen && (
        <DialogContent
          className="max-w-3xl [&>*]:min-w-0"
          overlayClassName="bg-black/10 supports-backdrop-filter:backdrop-blur-xs"
        >
          <BulkTagDialogContent {...contentProps} onClose={() => onOpenChange(false)} />
        </DialogContent>
      )}
    </Dialog>
  );
};
