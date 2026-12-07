import { useRef } from "react";

// MultiStep resets to its first step before calling onOpenChange(false), so a sheet that asks
// before closing has to ignore that reset or Keep editing lands on a different step.
export const useMultiStepClose = () => {
  const closing = useRef(false);
  return {
    onCancel: () => {
      closing.current = true;
    },
    step: (handler: (step: number) => void) => (next: number) => {
      if (!closing.current) handler(next);
    },
    open: (handler: (open: boolean) => void) => (next: boolean) => {
      closing.current = false;
      handler(next);
    }
  };
};
