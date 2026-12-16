import { ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Control, Controller, useForm, useFormState } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import axios from "axios";
import { CircleAlertIcon, InfoIcon } from "lucide-react";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Dialog,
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
  Input,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { useProject } from "@app/context";
import { agentVaultDescriptionSchema } from "@app/helpers/agentVaultDescription";
import {
  MCP_PUBLIC_URL_MAX_LENGTH,
  parseMcpPublicUrl,
  toMcpOrigin
} from "@app/helpers/agentVaultMcpUrl";
import { useDiscardChangesGuard } from "@app/hooks";
import {
  useCreateAgentVaultMcpGateway,
  useUpdateAgentVaultMcpGateway
} from "@app/hooks/api/agentVault";
import {
  TAgentVaultMcpGateway,
  TAgentVaultMcpGatewayWithToken
} from "@app/hooks/api/agentVault/types";
import { ApiErrorTypes } from "@app/hooks/api/types";
import { slugSchema } from "@app/lib/schemas";

const schema = z
  .object({
    name: slugSchema({ max: 64, field: "Name" }),
    description: agentVaultDescriptionSchema.optional(),
    publicUrl: z.string().trim().max(MCP_PUBLIC_URL_MAX_LENGTH),
    // Guarded before coercion: z.coerce turns "" into 0, which would report the range error instead.
    pollInterval: z
      .string()
      .or(z.number())
      .refine((value) => String(value).trim() !== "", "Poll interval is required")
      .pipe(
        z.coerce
          .number({ invalid_type_error: "Poll interval is required" })
          .int("Poll interval must be a whole number of seconds")
          .min(10, "Poll interval must be at least 10 seconds")
          .max(300, "Poll interval must be at most 300 seconds")
      )
  })
  .superRefine((data, ctx) => {
    if (!data.publicUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["publicUrl"],
        message: "Enter the address apps reach this MCP gateway at."
      });
      return;
    }
    const urlError = parseMcpPublicUrl(data.publicUrl).error;
    if (urlError) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["publicUrl"], message: urlError });
    }
  });

type FormData = z.infer<typeof schema>;

const ADVANCED_ITEM = "advanced-options";

const AdvancedOptions = ({
  control,
  children
}: {
  control: Control<FormData>;
  children: ReactNode;
}) => {
  const [openItem, setOpenItem] = useState("");
  const { errors, submitCount } = useFormState({ control });
  const hasError = Boolean(errors.pollInterval);

  useEffect(() => {
    if (hasError) setOpenItem(ADVANCED_ITEM);
  }, [hasError, submitCount]);

  return (
    <Accordion
      type="single"
      collapsible
      variant="ghost"
      value={openItem}
      onValueChange={setOpenItem}
    >
      <AccordionItem value={ADVANCED_ITEM}>
        <AccordionTrigger>Advanced Options</AccordionTrigger>
        <AccordionContent>
          <div className="flex flex-col gap-4">{children}</div>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  );
};

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  mcpGateway?: TAgentVaultMcpGateway;
  onCreated?: (mcpGatewayToken: TAgentVaultMcpGatewayWithToken) => void;
};

export const McpGatewayFormDialog = ({ isOpen, onOpenChange, mcpGateway, onCreated }: Props) => {
  const { projectId } = useProject();
  const createMcpGateway = useCreateAgentVaultMcpGateway(projectId);
  const updateMcpGateway = useUpdateAgentVaultMcpGateway(projectId);

  const lastMcpGateway = useRef(mcpGateway);
  if (isOpen) lastMcpGateway.current = mcpGateway;
  const shownMcpGateway = isOpen ? mcpGateway : lastMcpGateway.current;
  const isUpdate = Boolean(shownMcpGateway);

  const {
    clearErrors,
    control,
    handleSubmit,
    reset,
    setError,
    formState: { isDirty, isSubmitting }
  } = useForm<FormData>({ resolver: zodResolver(schema) });

  const [formError, setFormError] = useState<string | null>(null);
  const [dataToConfirm, setDataToConfirm] = useState<FormData | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const isPending = isSubmitting || isSaving;
  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty, onDiscard: () => onOpenChange(false) });

  const saveDelayNote = (() => {
    if (!shownMcpGateway?.heartbeat) return null;
    return shownMcpGateway.isHealthy
      ? "This MCP gateway picks up the change on its next poll."
      : "This MCP gateway is not connected right now. It picks up the change when it reconnects.";
  })();

  useLayoutEffect(() => {
    if (!isOpen) return undefined;

    reset({
      name: mcpGateway?.name ?? "",
      description: mcpGateway?.description ?? "",
      publicUrl: mcpGateway?.publicUrl ?? "",
      pollInterval: mcpGateway?.pollInterval ?? 60
    });
    setFormError(null);
    setDataToConfirm(null);

    return () => clearErrors();
  }, [isOpen, mcpGateway, reset, clearErrors]);

  const save = async (data: FormData) => {
    setFormError(null);
    const publicUrl = toMcpOrigin(data.publicUrl) ?? data.publicUrl;
    try {
      if (mcpGateway) {
        // Sent only when changed, so saving other settings never trips a check on the URL.
        const isUrlChanged = publicUrl !== mcpGateway.publicUrl;
        await updateMcpGateway.mutateAsync({
          mcpGatewayId: mcpGateway.id,
          name: data.name,
          description: data.description || null,
          pollInterval: data.pollInterval,
          ...(isUrlChanged && { publicUrl })
        });
        createNotification({ text: `MCP gateway "${data.name}" updated`, type: "success" });
      } else {
        const result = await createMcpGateway.mutateAsync({
          name: data.name,
          description: data.description || undefined,
          publicUrl,
          pollInterval: data.pollInterval
        });
        createNotification({ text: `MCP gateway "${data.name}" created`, type: "success" });
        onCreated?.(result);
      }

      onOpenChange(false);
    } catch (error) {
      // The mutations leave 400s and 409s to this form; anything else is a toast from the global handler.
      if (!axios.isAxiosError<{ error?: string; message?: unknown }>(error)) return;
      const { error: code, message } = error.response?.data ?? {};
      if (
        (code !== ApiErrorTypes.BadRequestError && code !== ApiErrorTypes.ConflictError) ||
        typeof message !== "string"
      ) {
        return;
      }
      if (/public URL/i.test(message)) {
        setError("publicUrl", { message });
        return;
      }
      if (/name/i.test(message)) {
        setError("name", { message });
        return;
      }
      setFormError(message);
    }
  };

  // Apps signed in through the saved URL are disconnected once it changes, so a change takes a confirmation.
  const onSubmit = async (data: FormData) => {
    const publicUrl = toMcpOrigin(data.publicUrl);
    if (mcpGateway?.publicUrl && publicUrl !== mcpGateway.publicUrl) {
      setDataToConfirm(data);
      return;
    }
    await save(data);
  };

  const pollIntervalField = (
    <Controller
      control={control}
      name="pollInterval"
      render={({ field, fieldState }) => (
        <Field>
          <FieldLabel>
            Poll Interval
            <Tooltip>
              <TooltipTrigger asChild>
                <InfoIcon />
              </TooltipTrigger>
              <TooltipContent className="max-w-sm">
                How often the MCP gateway refreshes its configuration, in seconds. This determines
                how long a change in these settings takes to reach a running MCP gateway.
              </TooltipContent>
            </Tooltip>
          </FieldLabel>
          <FieldContent>
            <Input {...field} type="number" isError={Boolean(fieldState.error)} />
            <FieldError>{fieldState.error?.message}</FieldError>
          </FieldContent>
        </Field>
      )}
    />
  );

  return (
    <>
      <Dialog open={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : requestDiscard())}>
        <DialogContent isPending={isPending}>
          {/* DialogContent spaces its own children; the form is the only one, so it has to carry the layout. */}
          <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-6">
            <DialogHeader>
              <DialogTitle>{isUpdate ? "Edit Settings" : "Create MCP Gateway"}</DialogTitle>
              <DialogDescription>
                Lets apps like Claude and ChatGPT use your MCP services.
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-4">
              <Controller
                control={control}
                name="name"
                render={({ field, fieldState }) => (
                  <Field>
                    <FieldLabel>Name</FieldLabel>
                    <FieldContent>
                      <Input
                        {...field}
                        placeholder="mcp-gateway-1"
                        isError={Boolean(fieldState.error)}
                      />
                      <FieldError>{fieldState.error?.message}</FieldError>
                    </FieldContent>
                  </Field>
                )}
              />
              <Controller
                control={control}
                name="description"
                render={({ field, fieldState }) => (
                  <Field>
                    <FieldLabel>Description</FieldLabel>
                    <FieldContent>
                      <Input
                        {...field}
                        placeholder="MCP access for the support team"
                        isError={Boolean(fieldState.error)}
                      />
                      <FieldError>{fieldState.error?.message}</FieldError>
                    </FieldContent>
                  </Field>
                )}
              />
              <Controller
                control={control}
                name="publicUrl"
                render={({ field, fieldState }) => (
                  <Field>
                    <FieldLabel htmlFor="mcp-gateway-public-url">Public URL</FieldLabel>
                    <FieldContent>
                      <Input
                        {...field}
                        id="mcp-gateway-public-url"
                        placeholder="https://mcp.acme.com"
                        autoComplete="off"
                        spellCheck={false}
                        isError={Boolean(fieldState.error)}
                      />
                      <FieldDescription>
                        Only the address, with no path. Apps connect at this address plus /mcp.
                      </FieldDescription>
                      <FieldError>{fieldState.error?.message}</FieldError>
                    </FieldContent>
                  </Field>
                )}
              />
              {shownMcpGateway ? (
                pollIntervalField
              ) : (
                <AdvancedOptions control={control}>{pollIntervalField}</AdvancedOptions>
              )}
              {saveDelayNote && (
                <Alert variant="info">
                  <InfoIcon />
                  <AlertDescription>{saveDelayNote}</AlertDescription>
                </Alert>
              )}
              {formError && (
                <Alert variant="danger">
                  <CircleAlertIcon />
                  <AlertDescription>{formError}</AlertDescription>
                </Alert>
              )}
            </div>

            <DialogFooter>
              <Button type="button" variant="ghost" isDisabled={isPending} onClick={requestDiscard}>
                Cancel
              </Button>
              <Button type="submit" variant="av" isPending={isPending}>
                {isUpdate ? "Save" : "Create"}
              </Button>
            </DialogFooter>
          </form>

          <AlertDialog
            open={Boolean(dataToConfirm)}
            isPending={isSaving}
            onOpenChange={(open) => {
              if (!open) setDataToConfirm(null);
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Change Public URL?</AlertDialogTitle>
                <AlertDialogDescription>
                  This disconnects the apps connected through the old URL. Running MCP gateways stop
                  serving them at their next poll. Point the new address at the MCP gateway, then
                  members connect their apps again with the new MCP URL.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel variant="outline">Cancel</AlertDialogCancel>
                {/* A plain button rather than AlertDialogAction, which closes before the save settles. */}
                <Button
                  variant="danger"
                  size="sm"
                  isPending={isSaving}
                  onClick={async () => {
                    if (!dataToConfirm) return;
                    setIsSaving(true);
                    await save(dataToConfirm);
                    setIsSaving(false);
                    setDataToConfirm(null);
                  }}
                >
                  Change URL
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Changes?"
        description="Your changes to this MCP gateway will be lost."
      />
    </>
  );
};
