import { memo, useCallback, useMemo } from "react";
import { Trash2 } from "lucide-react";

import {
  Badge,
  Combobox,
  Field,
  FieldError,
  IconButton,
  OrgIcon,
  ProjectIcon,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";

export type TTemplateV2RoleOption = { slug: string; name: string };

export type TTemplateV2AssigneeRow = {
  key: string;
  label: string;
  managedBy?: "org" | "project";
  roles: string[];
  missing: boolean;
  missingLabel: string;
};

type RowProps = TTemplateV2AssigneeRow & {
  roleOptions: TTemplateV2RoleOption[];
  isEditable: boolean;
  showManagedBy: boolean;
  onRolesChange: (key: string, roles: string[]) => void;
  onRemove: (key: string) => void;
};

// Memoized with primitive props so a draft change re-renders only the rows it touched; each row
// holds a role Combobox, which is costly to re-render for every member at once.
const AssigneeRow = memo(
  ({
    rowKey,
    label,
    managedBy,
    roles,
    missing,
    missingLabel,
    roleOptions,
    isEditable,
    showManagedBy,
    onRolesChange,
    onRemove
  }: Omit<RowProps, "key"> & { rowKey: string }) => {
    const options = useMemo(() => {
      const known = new Set(roleOptions.map(({ slug }) => slug));
      return [
        ...roleOptions,
        ...roles.filter((slug) => !known.has(slug)).map((slug) => ({ slug, name: slug }))
      ];
    }, [roleOptions, roles]);
    const value = useMemo(
      () => options.filter((option) => roles.includes(option.slug)),
      [options, roles]
    );

    return (
      <TableRow className="hover:bg-transparent">
        <TableCell className="py-2">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium text-foreground">{label}</span>
            {missing && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Badge variant="danger">{missingLabel}</Badge>
                </TooltipTrigger>
                <TooltipContent>Saving the template removes it.</TooltipContent>
              </Tooltip>
            )}
          </div>
        </TableCell>
        <TableCell className="py-2">
          <Field className="mb-0 max-w-[786px]">
            <Combobox
              multiple
              isDisabled={!isEditable || missing}
              options={options}
              value={value}
              onValueChange={(selected) =>
                onRolesChange(
                  rowKey,
                  selected.map((option) => option.slug)
                )
              }
              getOptionValue={(option) => option.slug}
              getOptionKeywords={(option) => [option.slug]}
              getOptionLabel={(option) => option.name}
              placeholder="Select roles..."
              searchAriaLabel="Search roles"
            />
            {!missing && roles.length === 0 && (
              <FieldError>At least one role is required</FieldError>
            )}
          </Field>
        </TableCell>
        {showManagedBy && (
          <TableCell className="py-2">
            {managedBy && (
              <Badge variant={managedBy}>
                {managedBy === "project" ? <ProjectIcon /> : <OrgIcon />}
                {managedBy === "project" ? "Project" : "Organization"}
              </Badge>
            )}
          </TableCell>
        )}
        {isEditable && (
          <TableCell className="w-5 py-2">
            <IconButton
              variant="ghost-muted"
              size="xs"
              aria-label={`Remove ${label}`}
              onClick={() => onRemove(rowKey)}
            >
              <Trash2 className="size-4" />
            </IconButton>
          </TableCell>
        )}
      </TableRow>
    );
  }
);

AssigneeRow.displayName = "AssigneeRow";

type TAssigneeSection = { strict: boolean; items: { key: string; roles: string[] }[] };

// Functional updates keep these callbacks stable, so a memoized row only re-renders when its own item changes.
export const useAssigneeRowHandlers = <S extends TAssigneeSection>(
  onChange: (update: (prev: S) => S) => void
) => {
  const onRolesChange = useCallback(
    (key: string, roles: string[]) =>
      onChange((prev) => ({
        ...prev,
        items: prev.items.map((item) => (item.key === key ? { ...item, roles } : item))
      })),
    [onChange]
  );
  const onRemove = useCallback(
    (key: string) =>
      onChange((prev) => ({ ...prev, items: prev.items.filter((item) => item.key !== key) })),
    [onChange]
  );
  return { onRolesChange, onRemove };
};

type Props = {
  nameHeader: string;
  rows: TTemplateV2AssigneeRow[];
  roleOptions: TTemplateV2RoleOption[];
  isEditable: boolean;
  onRolesChange: (key: string, roles: string[]) => void;
  onRemove: (key: string) => void;
};

export const TemplateV2AssigneeTable = ({
  nameHeader,
  rows,
  roleOptions,
  isEditable,
  onRolesChange,
  onRemove
}: Props) => {
  const showManagedBy = rows.some((row) => row.managedBy);
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{nameHeader}</TableHead>
          <TableHead>Roles</TableHead>
          {showManagedBy && <TableHead className="w-40">Managed By</TableHead>}
          {isEditable && <TableHead />}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map(({ key, ...row }) => (
          <AssigneeRow
            key={key}
            rowKey={key}
            {...row}
            roleOptions={roleOptions}
            isEditable={isEditable}
            showManagedBy={showManagedBy}
            onRolesChange={onRolesChange}
            onRemove={onRemove}
          />
        ))}
      </TableBody>
    </Table>
  );
};
