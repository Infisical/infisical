import { useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { MultiStep, type MultiStepResult } from "@infisical/cipher/ui/multi-step";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { z } from "zod";

import type { TProjectTemplate } from "@app/hooks/api/projectTemplates";
import { slugSchema } from "@app/lib/schemas";

import { duplicateNameMessage, readableFailure, saved } from "../../../access/toast";
import { useV4Adapter } from "../../../data/adapters";

type TemplateDetails = { name: string; description: string };

// The name and description form for both template versions; each caller decides what saving does.
export const TemplateDetailsDialog = ({
  title,
  completeLabel,
  initial,
  descriptionMaxLength,
  onSubmit,
  onOpenChange
}: {
  title: string;
  completeLabel: string;
  initial: TemplateDetails;
  // Legacy templates allow 500 characters, v2 templates 255.
  descriptionMaxLength: number;
  onSubmit: (details: TemplateDetails) => Promise<MultiStepResult>;
  onOpenChange: (open: boolean) => void;
}) => {
  const completed = useRef(false);
  const [draft, setDraft] = useState(initial);
  const guard = useDiscardChangesGuard({
    isDirty: draft.name !== initial.name || draft.description !== initial.description,
    onDiscard: () => onOpenChange(false)
  });
  const schema = z.object({
    name: slugSchema({ min: 1, max: 64, field: "Name" }),
    description: z
      .string()
      .max(descriptionMaxLength, `Description must be ${descriptionMaxLength} characters or fewer`)
  });

  return (
    <>
      <MultiStep
        variant="dialog"
        open
        onOpenChange={(open) => {
          if (open) return;
          if (completed.current) onOpenChange(false);
          else guard.requestDiscard();
        }}
        title={title}
        completeLabel={completeLabel}
        onComplete={async () => {
          const result = await onSubmit({
            name: draft.name,
            description: draft.description.trim()
          });
          if (result !== true) return result;
          completed.current = true;
          onOpenChange(false);
          return true;
        }}
        steps={[
          {
            title: "Details",
            validate: () => {
              const issues = schema.safeParse(draft).error?.flatten().fieldErrors;
              if (!issues) return true;
              return {
                fields: {
                  ...(issues.name?.[0] ? { name: issues.name[0] } : {}),
                  ...(issues.description?.[0] ? { description: issues.description[0] } : {})
                }
              };
            },
            content: (
              <Stack gap={16}>
                <Field
                  label="Name"
                  name="name"
                  description="Lowercase letters, numbers and hyphens."
                >
                  <Input
                    mono
                    placeholder="production-services"
                    autoComplete="off"
                    data-1p-ignore
                    value={draft.name}
                    onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                  />
                </Field>
                <Field label="Description" name="description" optional>
                  <Textarea
                    rows={4}
                    value={draft.description}
                    onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                  />
                </Field>
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog {...guard.discardDialogProps} />
    </>
  );
};

export const LegacyTemplateDetailsDialog = ({
  template,
  onOpenChange
}: {
  template: TProjectTemplate;
  onOpenChange: (open: boolean) => void;
}) => {
  const updateTemplate = useV4Adapter("productSettings").useUpdateProjectTemplate();

  return (
    <TemplateDetailsDialog
      title="Edit template details"
      completeLabel="Save"
      initial={{ name: template.name, description: template.description ?? "" }}
      descriptionMaxLength={500}
      onOpenChange={onOpenChange}
      onSubmit={async ({ name, description }) => {
        try {
          await updateTemplate.mutateAsync({ templateId: template.id, name, description });
        } catch (error) {
          const conflict = duplicateNameMessage(error, name);
          if (conflict) return { fields: { name: conflict } };
          return readableFailure("Couldn't update template details")(error);
        }
        saved("Template details updated");
        return true;
      }}
    />
  );
};
