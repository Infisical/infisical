import { Combobox } from "@infisical/cipher/ui/combobox";
import type { FieldWidth } from "@infisical/cipher/ui/input";
import { Select, type SelectOption } from "@infisical/cipher/ui/select";

import { SELECT_OPTION_LIMIT } from "./select-option-limit";

type OptionSelectProps = {
  options: readonly SelectOption[];
  label: string;
  value?: string;
  onChange?: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  disabledReason?: string;
  invalid?: boolean;
  width?: FieldWidth;
  id?: string;
  "aria-describedby"?: string;
};

export const OptionSelect = ({ options, ...props }: OptionSelectProps) =>
  options.length > SELECT_OPTION_LIMIT ? (
    <Combobox {...props} options={options} />
  ) : (
    // v4-check-ignore select-option-count -- OptionSelect switches to Combobox past the limit
    <Select {...props} options={options} />
  );
