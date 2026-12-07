import { ControllerRenderProps } from "react-hook-form";

import {
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@app/components/v3";
import {
  SECONDS_DURATION_UNIT_OPTIONS,
  SecondsDurationUnit,
  useSecondsDuration
} from "@app/hooks/useSecondsDuration";

export const SECONDS_DURATION_GRID = "grid grid-cols-[minmax(0,1fr)_9rem] gap-2";

type Props = {
  id: string;
  /** A form field that holds whole seconds as a string. */
  field: ControllerRenderProps<any, string>;
  unitAriaLabel: string;
  min: string;
  placeholder?: string;
  isError?: boolean;
};

/** An amount and a Seconds/Minutes/Hours/Days unit, read from and written to a seconds field. */
export const SecondsDurationInput = ({
  id,
  field,
  unitAriaLabel,
  min,
  placeholder,
  isError
}: Props) => {
  const { amount, unit, setDuration } = useSecondsDuration(
    String(field.value ?? ""),
    field.onChange
  );

  return (
    <div className={SECONDS_DURATION_GRID}>
      <Input
        ref={field.ref}
        id={id}
        name={field.name}
        placeholder={placeholder}
        type="number"
        min={min}
        step="1"
        value={amount}
        onChange={(e) => setDuration({ amount: e.target.value, unit })}
        onBlur={field.onBlur}
        isError={isError}
      />
      <Select
        value={unit}
        onValueChange={(next) => setDuration({ amount, unit: next as SecondsDurationUnit })}
      >
        <SelectTrigger aria-label={unitAriaLabel} className="w-full" isError={isError}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="popper">
          {SECONDS_DURATION_UNIT_OPTIONS.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
};
