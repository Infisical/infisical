import { type ReactNode, useEffect, useEffectEvent, useState } from "react";

type Props = {
  disabled: boolean;
  onFile: (file: File) => void;
  children: ReactNode;
};

export function OverviewFileDrop({ disabled, onFile, children }: Props) {
  const [active, setActive] = useState(false);
  const accept = useEffectEvent((file: File) => onFile(file));

  useEffect(() => {
    const reset = () => setActive(false);
    const handleDrag = (event: DragEvent) => {
      const transfer = event.dataTransfer;
      if (!transfer?.types.includes("Files")) return;
      if (
        event.defaultPrevented ||
        document.querySelector('[role="dialog"], [role="alertdialog"]')
      ) {
        reset();
        return;
      }
      event.preventDefault();
      transfer.dropEffect = disabled ? "none" : "copy";
      if (event.type === "drop") {
        reset();
        const file = transfer.files[0];
        if (!disabled && file) accept(file);
      } else {
        setActive(!disabled);
      }
    };
    const leave = (event: DragEvent) => {
      if (!event.relatedTarget) reset();
    };
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") reset();
    };
    const controller = new AbortController();
    const { signal } = controller;
    window.addEventListener("dragenter", handleDrag, { signal });
    window.addEventListener("dragover", handleDrag, { signal });
    window.addEventListener("drop", handleDrag, { signal });
    window.addEventListener("dragleave", leave, { signal });
    window.addEventListener("dragend", reset, { signal });
    window.addEventListener("blur", reset, { signal });
    window.addEventListener("keydown", cancel, { signal });
    return () => controller.abort();
  }, [disabled]);

  return active && !disabled ? children : null;
}
