import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@infisical/cipher/ui/radio-group";

import { PAM_PRODUCT_ROLE_OPTIONS } from "@app/helpers/roles";

import { failed, saved } from "../../toast";

export const ProductRoleField = ({
  id,
  value,
  onChange,
  disabled
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) => (
  <RadioGroup aria-label="Product role" value={value} onValueChange={onChange} disabled={disabled}>
    {PAM_PRODUCT_ROLE_OPTIONS.map((option) => (
      <RadioGroupItem
        key={option.value}
        id={`${id}-${option.value}`}
        value={option.value}
        label={option.label}
        description={option.description}
      />
    ))}
  </RadioGroup>
);

export const ProductRoleDialog = ({
  open,
  onOpenChange,
  name,
  currentRole,
  onSave,
  successMessage,
  failureMessage
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  currentRole: string;
  onSave: (role: string) => Promise<unknown>;
  successMessage: string;
  failureMessage: string;
}) => {
  const [role, setRole] = useState(currentRole);
  const [pending, setPending] = useState(false);

  const save = async () => {
    setPending(true);
    try {
      await onSave(role);
      saved(successMessage);
      onOpenChange(false);
    } catch (error) {
      failed(failureMessage, error);
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>{`Edit product role for ${name}`}</DialogTitle>
        </DialogHeader>
        <ProductRoleField id="pam-edit-role" value={role} onChange={setRole} />
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="accent"
            loading={pending}
            disabledReason={role === currentRole ? "Already the current role" : undefined}
            onClick={save}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export const ProductRemoveDialog = ({
  open,
  onOpenChange,
  title,
  description,
  confirmText,
  actionLabel,
  onConfirm
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmText: string;
  actionLabel: string;
  onConfirm: () => void;
}) => (
  <AlertDialog open={open} onOpenChange={onOpenChange}>
    <AlertDialogContent tone="danger" confirmText={confirmText}>
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{description}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction variant="destructive" onClick={onConfirm}>
          {actionLabel}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
);
