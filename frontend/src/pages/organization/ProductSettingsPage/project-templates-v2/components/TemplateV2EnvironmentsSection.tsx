import { useState } from "react";
import slugify from "@sindresorhus/slugify";
import { ChevronDown, ChevronUp, Plus, Trash2 } from "lucide-react";

import {
  Button,
  Field,
  FieldError,
  IconButton,
  Input,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@app/components/v3";
import {
  newDraftKey,
  TProjectTemplateV2Draft,
  TTemplateV2DraftEnvironment
} from "@app/helpers/projectTemplateV2";
import { slugSchema } from "@app/lib/schemas";

import { TemplateV2SectionCard } from "./TemplateV2SectionCard";

type Section = TProjectTemplateV2Draft["environments"];

type Props = {
  section: Section;
  onChange: (section: Section) => void;
  isEditable: boolean;
  environmentLimit?: number;
  // Errors show once the user leaves a field or tries to save, never on a row they just added.
  showErrors: boolean;
};

export const environmentErrors = ({ name, slug }: TTemplateV2DraftEnvironment) => ({
  name: name.trim() ? undefined : "Name is required",
  slug: slugSchema({ min: 1, max: 64 }).safeParse(slug).error?.issues[0]?.message
});

export const TemplateV2EnvironmentsSection = ({
  section,
  onChange,
  isEditable,
  environmentLimit,
  showErrors
}: Props) => {
  const [customSlugKeys, setCustomSlugKeys] = useState<Set<string>>(() => new Set());
  const [touchedFields, setTouchedFields] = useState<Set<string>>(() => new Set());
  const touch = (field: string) => setTouchedFields((prev) => new Set(prev).add(field));
  const isVisible = (field: string) => showErrors || touchedFields.has(field);
  const { items } = section;

  const setItems = (next: TTemplateV2DraftEnvironment[]) => onChange({ ...section, items: next });

  const updateItem = (key: string, patch: Partial<TTemplateV2DraftEnvironment>) =>
    setItems(items.map((item) => (item.key === key ? { ...item, ...patch } : item)));

  const move = (from: number, to: number) => {
    const next = [...items];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    setItems(next);
  };

  const isLimitReached = Boolean(environmentLimit) && items.length >= (environmentLimit ?? 0);

  return (
    <TemplateV2SectionCard
      title="Environments"
      description="Environments created in every linked project."
      count={items.length}
      emptyText="No environments yet. Add one, and every linked project gets it on the next apply."
      action={
        isEditable && (
          <Button
            variant="project"
            isDisabled={isLimitReached}
            title={
              isLimitReached
                ? `Your plan allows ${environmentLimit} environments per project.`
                : undefined
            }
            onClick={() => setItems([...items, { key: newDraftKey(), name: "", slug: "" }])}
          >
            <Plus className="size-4" />
            Add Environment
          </Button>
        )
      }
    >
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead>Slug</TableHead>
            {isEditable && <TableHead className="w-32" />}
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((item, pos) => {
            const errors = environmentErrors(item);
            const isSaved = Boolean(item.id);
            return (
              <TableRow key={item.key} className="hover:bg-transparent">
                <TableCell className="align-top">
                  {isEditable ? (
                    <Field className="mb-0">
                      <Input
                        value={item.name}
                        placeholder="Name..."
                        className="h-8 px-2 text-sm"
                        isError={Boolean(errors.name) && isVisible(`${item.key}:name`)}
                        onBlur={() => touch(`${item.key}:name`)}
                        onChange={(e) => {
                          const name = e.target.value;
                          updateItem(item.key, {
                            name,
                            ...(!isSaved && !customSlugKeys.has(item.key)
                              ? { slug: slugify(name, { lowercase: true }) }
                              : {})
                          });
                        }}
                      />
                      {errors.name && isVisible(`${item.key}:name`) && (
                        <FieldError>{errors.name}</FieldError>
                      )}
                    </Field>
                  ) : (
                    item.name
                  )}
                </TableCell>
                <TableCell className="align-top">
                  {isEditable ? (
                    <Field className="mb-0">
                      <Input
                        value={item.slug}
                        placeholder="Slug..."
                        className="h-8 px-2 text-sm"
                        disabled={isSaved}
                        isError={Boolean(errors.slug) && isVisible(`${item.key}:slug`)}
                        onBlur={() => touch(`${item.key}:slug`)}
                        onChange={(e) => {
                          setCustomSlugKeys((prev) => new Set(prev).add(item.key));
                          updateItem(item.key, { slug: e.target.value });
                        }}
                      />
                      {!isSaved && errors.slug && isVisible(`${item.key}:slug`) && (
                        <FieldError>{errors.slug}</FieldError>
                      )}
                    </Field>
                  ) : (
                    item.slug
                  )}
                </TableCell>
                {isEditable && (
                  <TableCell className="align-top">
                    <div className="flex items-center justify-end gap-2">
                      <IconButton
                        variant="ghost-muted"
                        size="xs"
                        aria-label={`Move ${item.name || "environment"} up`}
                        isDisabled={pos === 0}
                        onClick={() => move(pos, pos - 1)}
                      >
                        <ChevronUp className="size-4" />
                      </IconButton>
                      <IconButton
                        variant="ghost-muted"
                        size="xs"
                        aria-label={`Move ${item.name || "environment"} down`}
                        isDisabled={pos === items.length - 1}
                        onClick={() => move(pos, pos + 1)}
                      >
                        <ChevronDown className="size-4" />
                      </IconButton>
                      <IconButton
                        variant="ghost-muted"
                        size="xs"
                        aria-label={`Remove ${item.name || "environment"}`}
                        onClick={() => setItems(items.filter(({ key }) => key !== item.key))}
                      >
                        <Trash2 className="size-4" />
                      </IconButton>
                    </div>
                  </TableCell>
                )}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </TemplateV2SectionCard>
  );
};
