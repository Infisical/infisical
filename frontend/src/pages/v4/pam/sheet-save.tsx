import { createContext, type ReactNode, useContext, useRef } from "react";
import { createPortal } from "react-dom";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { SheetFooter, useSheetView } from "@infisical/cipher/ui/sheet";

const FooterSlot = createContext<HTMLElement | null>(null);

export const SaveFooterSlot = FooterSlot.Provider;

export const useSheetDiscardGuard = ({
  dirty,
  onClose,
  onTabChange
}: {
  dirty: boolean;
  onClose: () => void;
  onTabChange: (tab: string) => void;
}) => {
  const pendingTab = useRef<string | null>(null);
  const guard = useDiscardChangesGuard({
    isDirty: dirty,
    onDiscard: () => {
      const nextTab = pendingTab.current;
      pendingTab.current = null;
      if (nextTab) onTabChange(nextTab);
      else onClose();
    }
  });
  return {
    requestClose: () => {
      pendingTab.current = null;
      guard.requestDiscard();
    },
    requestTab: (next: string) => {
      pendingTab.current = next;
      guard.requestDiscard();
    },
    discardDialogProps: guard.discardDialogProps
  };
};

type SaveActionsProps = {
  dirty: boolean;
  pending: boolean;
  form?: string;
  disabledReason?: string;
  error?: ReactNode;
  onSave?: () => void;
  onDiscard: () => void;
};

export const SaveActions = ({
  dirty,
  pending,
  form,
  disabledReason,
  error,
  onSave,
  onDiscard
}: SaveActionsProps) => (
  <Stack gap={8}>
    {error && <Alert tone="bad" title={error} />}
    <Inline gap={8} justify="end">
      <Button
        variant="outline"
        disabledReason={
          (!dirty && "No changes to discard") ||
          (pending && "Wait for the save to finish") ||
          undefined
        }
        onClick={onDiscard}
      >
        Discard
      </Button>
      <Button
        variant="accent"
        type={form ? "submit" : "button"}
        form={form}
        loading={pending}
        disabledReason={dirty ? disabledReason : "No changes to save"}
        onClick={onSave}
      >
        Save
      </Button>
    </Inline>
  </Stack>
);

export const SheetSaveFooter = (props: SaveActionsProps) => {
  const view = useSheetView();
  const slot = useContext(FooterSlot);
  const actions = <SaveActions {...props} />;
  if (view)
    return view.footer ? createPortal(<SheetFooter>{actions}</SheetFooter>, view.footer) : null;
  if (slot) return createPortal(actions, slot);
  return <SheetFooter>{actions}</SheetFooter>;
};
