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
    const fileTransfer = (event: DragEvent) => {
      const transfer = event.dataTransfer;
      if (
        !transfer?.types.includes("Files") ||
        event.defaultPrevented ||
        document.querySelector('[role="dialog"], [role="alertdialog"]')
      )
        return undefined;
      event.preventDefault();
      if (disabled) {
        transfer.dropEffect = "none";
        return undefined;
      }
      return transfer;
    };
    const handleEnter = (event: DragEvent) => setActive(Boolean(fileTransfer(event)));
    const handleOver = (event: DragEvent) => {
      const transfer = fileTransfer(event);
      if (transfer) transfer.dropEffect = "copy";
      setActive(Boolean(transfer));
    };
    const handleDrop = (event: DragEvent) => {
      reset();
      const file = fileTransfer(event)?.files[0];
      if (file) accept(file);
    };
    const leave = (event: DragEvent) => {
      if (!event.relatedTarget) reset();
    };
    const cancel = (event: KeyboardEvent) => {
      if (event.key === "Escape") reset();
    };
    const controller = new AbortController();
    const { signal } = controller;
    window.addEventListener("dragenter", handleEnter, { signal });
    window.addEventListener("dragover", handleOver, { signal });
    window.addEventListener("drop", handleDrop, { signal });
    window.addEventListener("dragleave", leave, { signal });
    window.addEventListener("dragend", reset, { signal });
    window.addEventListener("blur", reset, { signal });
    window.addEventListener("keydown", cancel, { signal });
    return () => controller.abort();
  }, [disabled]);

  return active && !disabled ? children : null;
}
