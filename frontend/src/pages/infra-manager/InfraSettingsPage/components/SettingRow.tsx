import { Field, FieldContent, FieldDescription, Label, Toggle } from "@app/components/v3";

type Props = {
  id: string;
  label: string;
  description: string;
  isChecked: boolean;
  onChange: (isChecked: boolean) => void;
};

export const ToggleRow = ({ id, label, description, isChecked, onChange }: Props) => (
  <Field orientation="horizontal">
    <FieldContent>
      <Label htmlFor={id}>{label}</Label>
      <FieldDescription>{description}</FieldDescription>
    </FieldContent>
    <Toggle id={id} variant="project" checked={isChecked} onCheckedChange={onChange} />
  </Field>
);
