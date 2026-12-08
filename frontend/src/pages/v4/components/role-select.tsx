import type { ComponentProps } from "react";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Select, type SelectOption } from "@infisical/cipher/ui/select";

import { roleOptions } from "../access/roles";
import { SELECT_OPTION_LIMIT } from "./select-option-limit";

type RoleSelectProps = Omit<ComponentProps<typeof Select>, "options"> &
  (
    | { roles: Parameters<typeof roleOptions>[0]; options?: never }
    | { options: readonly SelectOption[]; roles?: never }
  );

export const RoleSelect = ({ roles, options, ...props }: RoleSelectProps) => {
  const choices = roles ? roleOptions(roles) : options;
  if (roles || choices.length > SELECT_OPTION_LIMIT)
    return (
      <Combobox
        label={props.label ?? props["aria-label"] ?? "Role"}
        options={choices}
        value={props.value}
        onChange={props.onChange ?? props.onValueChange}
        placeholder={props.placeholder}
        disabled={props.disabled}
        disabledReason={props.disabledReason}
        invalid={props.invalid}
        width={props.width}
        align={props.align}
      />
    );
  // v4-check-ignore select-option-count -- a fixed role list at or under the limit; custom roles take the Combobox above
  return <Select {...props} options={choices} />;
};
