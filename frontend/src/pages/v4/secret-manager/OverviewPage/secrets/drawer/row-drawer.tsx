import { type ReactNode, type Ref, useRef } from "react";
import { Button } from "@infisical/cipher/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";

export function DrawerMenu({
  ref,
  label,
  onCloseAutoFocus,
  children
}: {
  ref?: Ref<HTMLButtonElement>;
  label: string;
  onCloseAutoFocus?: (event: Event) => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button ref={ref} variant="ghost" size="icon-sm" iconOnly icon="more">
          {`More actions for ${label}`}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={onCloseAutoFocus}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function RowDrawer({
  title,
  badges,
  actions,
  footer,
  pending,
  onClose,
  children
}: {
  title: string;
  badges?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  pending?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        ref={content}
        side="bottom"
        pending={pending}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          content.current?.focus({ preventScroll: true });
        }}
        aria-describedby={undefined}
      >
        <SheetHeader actions={actions}>
          <SheetTitle badges={badges}>{title}</SheetTitle>
        </SheetHeader>
        <SheetBody>{children}</SheetBody>
        {footer && <SheetFooter>{footer}</SheetFooter>}
      </SheetContent>
    </Sheet>
  );
}
