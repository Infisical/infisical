import { useEffect, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DiscardChangesAlertDialog,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
  Input,
  RadioGroup,
  RadioGroupItem
} from "@app/components/v3";
import { useScopeVariant } from "@app/hooks";
import { useUpdateGateway } from "@app/hooks/api/gateways-v2";
import { TGatewayV2 } from "@app/hooks/api/gateways-v2/types";
import {
  isGatewayCliReleaseVersion,
  normalizeGatewayCliVersion
} from "@app/hooks/api/gateways-v2/utils";
import { useDiscardChangesGuard } from "@app/hooks/useDiscardChangesGuard";

const formSchema = z
  .object({
    mode: z.enum(["latest", "pinned", "manual"]),
    version: z.string()
  })
  .superRefine(({ mode, version }, ctx) => {
    if (mode === "pinned" && !isGatewayCliReleaseVersion(normalizeGatewayCliVersion(version))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["version"],
        message: "Enter an Infisical CLI release version, such as 0.45.19"
      });
    }
  });

type TFormData = z.infer<typeof formSchema>;

type FormProps = {
  gateway: TGatewayV2;
  onClose: () => void;
  onDirtyChange: (isDirty: boolean) => void;
  updateGateway: ReturnType<typeof useUpdateGateway>;
};

const GatewayVersionForm = ({ gateway, onClose, onDirtyChange, updateGateway }: FormProps) => {
  const scopeVariant = useScopeVariant();
  const { mode: currentMode, pinnedVersion } = gateway.autoUpdate;

  const {
    control,
    handleSubmit,
    formState: { isDirty }
  } = useForm<TFormData>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      mode: currentMode,
      version:
        pinnedVersion ??
        (gateway.cliVersion && isGatewayCliReleaseVersion(gateway.cliVersion)
          ? gateway.cliVersion
          : "")
    }
  });
  const mode = useWatch({ control, name: "mode" });

  useEffect(() => {
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);

  const onFormSubmit = ({ mode: nextMode, version }: TFormData) => {
    const nextPinnedVersion = normalizeGatewayCliVersion(version);
    if (
      nextMode === currentMode &&
      (nextMode !== "pinned" || nextPinnedVersion === pinnedVersion)
    ) {
      onClose();
      return;
    }

    updateGateway.mutate(
      {
        gatewayId: gateway.id,
        autoUpdate:
          nextMode === "pinned"
            ? { mode: nextMode, pinnedVersion: nextPinnedVersion }
            : { mode: nextMode }
      },
      {
        onSuccess: () => {
          createNotification({
            type: "success",
            text: {
              latest: "Gateway now follows the latest release",
              pinned: `Gateway pinned to v${nextPinnedVersion}`,
              manual: "Gateway set to manual updates"
            }[nextMode]
          });
          onClose();
        }
      }
    );
  };

  return (
    <form onSubmit={handleSubmit(onFormSubmit)} className="flex flex-col gap-4">
      <Controller
        control={control}
        name="mode"
        render={({ field }) => (
          <RadioGroup value={field.value} onValueChange={field.onChange}>
            <FieldLabel htmlFor="gateway-version-latest" variant={scopeVariant}>
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldTitle>Latest Release</FieldTitle>
                  <FieldDescription>
                    Update to each new Infisical CLI release 48 hours after it&apos;s published.
                  </FieldDescription>
                </FieldContent>
                <RadioGroupItem value="latest" id="gateway-version-latest" />
              </Field>
            </FieldLabel>
            <FieldLabel htmlFor="gateway-version-pinned" variant={scopeVariant}>
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldTitle>Pinned Version</FieldTitle>
                  <FieldDescription>
                    Keep the gateway on one release, even if someone installs a newer one on its
                    host.
                  </FieldDescription>
                </FieldContent>
                <RadioGroupItem value="pinned" id="gateway-version-pinned" />
              </Field>
            </FieldLabel>
            <FieldLabel htmlFor="gateway-version-manual" variant={scopeVariant}>
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldTitle>Manual Updates</FieldTitle>
                  <FieldDescription>
                    Infisical doesn&apos;t update the gateway. It keeps the version it runs until
                    someone installs another one on its host.
                  </FieldDescription>
                </FieldContent>
                <RadioGroupItem value="manual" id="gateway-version-manual" />
              </Field>
            </FieldLabel>
          </RadioGroup>
        )}
      />
      {mode === "pinned" && (
        <Controller
          control={control}
          name="version"
          render={({ field, fieldState: { error } }) => (
            <Field data-invalid={Boolean(error)}>
              <FieldLabel htmlFor="gateway-pinned-version">Version</FieldLabel>
              <Input
                {...field}
                id="gateway-pinned-version"
                placeholder="0.45.19"
                isError={Boolean(error)}
                autoComplete="off"
              />
              <FieldError>{error?.message}</FieldError>
            </Field>
          )}
        />
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="ghost" type="button">
            Cancel
          </Button>
        </DialogClose>
        <Button
          variant={scopeVariant}
          type="submit"
          isPending={updateGateway.isPending}
          isDisabled={updateGateway.isPending}
        >
          Save Changes
        </Button>
      </DialogFooter>
    </form>
  );
};

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  gateway: TGatewayV2;
};

export const GatewayVersionDialog = ({ isOpen, onOpenChange, gateway }: Props) => {
  const updateGateway = useUpdateGateway();
  const [isDirty, setIsDirty] = useState(false);

  const close = () => {
    setIsDirty(false);
    onOpenChange(false);
  };

  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty, onDiscard: close });

  const handleOpenChange = (open: boolean) => {
    if (open) {
      onOpenChange(true);
      return;
    }
    requestDiscard();
  };

  return (
    <>
      <Dialog open={isOpen} onOpenChange={handleOpenChange}>
        <DialogContent isPending={updateGateway.isPending}>
          <DialogHeader>
            <DialogTitle>Gateway Version</DialogTitle>
            <DialogDescription>
              Choose which Infisical CLI version this gateway runs.
            </DialogDescription>
          </DialogHeader>
          <GatewayVersionForm
            gateway={gateway}
            updateGateway={updateGateway}
            onClose={close}
            onDirtyChange={setIsDirty}
          />
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Changes?"
        description="Your gateway version change will be lost."
      />
    </>
  );
};
