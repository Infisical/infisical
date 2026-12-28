import type { ComponentProps } from "react";
import { Textarea } from "@infisical/cipher/ui/textarea";

import styles from "./overview.module.css";

const joinLines = (text: string) => text.replace(/\n+$/, "").replace(/\n/g, " ");

export function NameField({
  onValueChange,
  onKeyDown,
  boxed,
  ...field
}: Omit<ComponentProps<typeof Textarea>, "onChange" | "className" | "rows"> & {
  boxed?: boolean;
  onValueChange: (value: string) => void;
}) {
  return (
    <Textarea
      {...field}
      rows={1}
      className={boxed ? styles.boxedName : `${styles.inlineInput} ${styles.nameField}`}
      aria-multiline={false}
      autoComplete="off"
      spellCheck={false}
      onChange={(event) => {
        const { currentTarget: element } = event;
        if (element.value.includes("\n")) {
          const before = joinLines(element.value.slice(0, element.selectionEnd));
          element.value = before + joinLines(element.value.slice(element.selectionEnd));
          element.setSelectionRange(before.length, before.length);
        }
        onValueChange(element.value);
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
      }}
    />
  );
}
