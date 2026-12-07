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
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
  Input,
  RadioGroup,
  RadioGroupItem,
  Toggle,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { useProject } from "@app/context";
import { agentVaultDescriptionSchema } from "@app/helpers/agentVaultDescription";
import { addHostListIssues } from "@app/helpers/agentVaultHostPattern";
import {
  AgentVaultTrafficPolicy,
  isServiceHostsPolicy,
  useCreateAgentVaultProxy,
  useUpdateAgentVaultProxy
} from "@app/hooks/api/agentVault";
import { TAgentVaultProxy, TAgentVaultProxyWithToken } from "@app/hooks/api/agentVault/types";
import { ApiErrorTypes } from "@app/hooks/api/types";
import { slugSchema } from "@app/lib/schemas";

const TRAFFIC_POLICY_CHOICES = [
  {
    value: AgentVaultTrafficPolicy.AnyHost,
    title: "Any host",
    description: "Allow requests to reach any host."
  },
  {
    value: AgentVaultTrafficPolicy.ServiceHosts,
    title: "Service hosts only",
    description: "Only allow requests to reach hosts that the session's services cover."
  }
];

const MCP_PUBLIC_URL_MAX_LENGTH = 2048;

// The origin the server would store, or null when the value can't be one. Only the shape is checked here: the server
// refuses Infisical's own address and a URL another proxy uses.
const toMcpOrigin = (value: string) => {
  try {
    const url = new URL(value.trim());
    const isLocalhost = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalhost)) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== "/") return null;
    if (url.hostname.endsWith(".")) url.hostname = url.hostname.replace(/\.+$/, "");
    return url.origin;
  } catch {
    return null;
  }
};

const schema = z
  .object({
    name: slugSchema({ max: 64, field: "Name" }),
    description: agentVaultDescriptionSchema.optional(),
    trafficPolicy: z.nativeEnum(AgentVaultTrafficPolicy),
    allowedHosts: z.string().trim().max(1024).optional(),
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
      ),
    mcpEndpointEnabled: z.boolean(),
    mcpPublicUrl: z.string().trim().max(MCP_PUBLIC_URL_MAX_LENGTH)
  })
  .superRefine((data, ctx) => {
    if (data.mcpPublicUrl && !toMcpOrigin(data.mcpPublicUrl)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["mcpPublicUrl"],
        message: "Enter only the https address, with no path, such as https://mcp.example.com."
      });
    } else if (data.mcpEndpointEnabled && !data.mcpPublicUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["mcpPublicUrl"],
        message: "Enter the address apps reach this proxy at."
      });
    }
    // Only under the service-hosts policy, where the field is on screen: an any-host proxy ignores the
    // list, and a stale value in a hidden field would block Save with an error nothing shows.
    if (data.trafficPolicy !== AgentVaultTrafficPolicy.ServiceHosts) return;
    addHostListIssues(data.allowedHosts, ctx, ["allowedHosts"]);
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
  const hasError = Boolean(errors.allowedHosts || errors.pollInterval);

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
  proxy?: TAgentVaultProxy;
  onCreated?: (proxyToken: TAgentVaultProxyWithToken) => void;
};

export const ProxyFormDialog = ({ isOpen, onOpenChange, proxy, onCreated }: Props) => {
  const { projectId } = useProject();
  const createProxy = useCreateAgentVaultProxy(projectId);
  const updateProxy = useUpdateAgentVaultProxy(projectId);

  const lastProxy = useRef(proxy);
  if (isOpen) lastProxy.current = proxy;
  const shownProxy = isOpen ? proxy : lastProxy.current;
  const isUpdate = Boolean(shownProxy);

  const {
    clearErrors,
    control,
    handleSubmit,
    reset,
    setValue,
    watch,
    formState: { isSubmitting }
  } = useForm<FormData>({ resolver: zodResolver(schema) });

  const isServiceHostsOnly = watch("trafficPolicy") === AgentVaultTrafficPolicy.ServiceHosts;
  const isMcpEndpointEnabled = watch("mcpEndpointEnabled");
  const savedMcpPublicUrl = shownProxy?.mcpPublicUrl ?? null;
  // A saved URL stays on screen with the endpoint off, so it can be cleared.
  const showsMcpPublicUrl = isMcpEndpointEnabled || Boolean(savedMcpPublicUrl);
  const [formError, setFormError] = useState<string | null>(null);
  const [dataToConfirm, setDataToConfirm] = useState<FormData | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const saveDelayNote = (() => {
    if (!shownProxy?.heartbeat) return null;
    return shownProxy.isHealthy
      ? "This proxy picks up the change on its next poll."
      : "This proxy is not connected right now. It picks up the change when it reconnects.";
  })();

  useLayoutEffect(() => {
    if (!isOpen) return undefined;

    reset({
      name: proxy?.name ?? "",
      description: proxy?.description ?? "",
      trafficPolicy:
        proxy && isServiceHostsPolicy(proxy.trafficPolicy)
          ? AgentVaultTrafficPolicy.ServiceHosts
          : AgentVaultTrafficPolicy.AnyHost,
      allowedHosts: proxy?.allowedHosts ?? "",
      pollInterval: proxy?.pollInterval ?? 60,
      mcpEndpointEnabled: proxy?.mcpEndpointEnabled ?? false,
      mcpPublicUrl: proxy?.mcpPublicUrl ?? ""
    });
    setFormError(null);
    setDataToConfirm(null);

    return () => clearErrors();
  }, [isOpen, proxy, reset, clearErrors]);

  const save = async (data: FormData) => {
    setFormError(null);
    const mcpPublicUrl = data.mcpPublicUrl ? toMcpOrigin(data.mcpPublicUrl) : null;
    try {
      const payload = {
        name: data.name,
        trafficPolicy: data.trafficPolicy,
        allowedHosts: data.allowedHosts ? data.allowedHosts : null,
        pollInterval: data.pollInterval
      };

      if (proxy) {
        // Sent only when changed, so saving other settings never trips a check on the endpoint.
        const isEnabledChanged = data.mcpEndpointEnabled !== (proxy.mcpEndpointEnabled ?? false);
        const isUrlChanged = mcpPublicUrl !== (proxy.mcpPublicUrl ?? null);
        await updateProxy.mutateAsync({
          proxyId: proxy.id,
          ...payload,
          description: data.description || null,
          ...(isEnabledChanged && { mcpEndpointEnabled: data.mcpEndpointEnabled }),
          ...(isUrlChanged && { mcpPublicUrl })
        });
        createNotification({ text: `Proxy "${data.name}" updated`, type: "success" });
      } else {
        const result = await createProxy.mutateAsync({
          ...payload,
          description: data.description || undefined,
          ...(data.mcpEndpointEnabled && { mcpEndpointEnabled: true }),
          ...(mcpPublicUrl ? { mcpPublicUrl } : {})
        });
        createNotification({ text: `Proxy "${data.name}" created`, type: "success" });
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
      setFormError(message);
    }
  };

  // Apps signed in through the saved URL stop working once it changes or the endpoint turns off, so both take a
  // confirmation.
  const onSubmit = async (data: FormData) => {
    const mcpPublicUrl = data.mcpPublicUrl ? toMcpOrigin(data.mcpPublicUrl) : null;
    const isTurningOff = Boolean(proxy?.mcpEndpointEnabled) && !data.mcpEndpointEnabled;
    if (isTurningOff || (proxy?.mcpPublicUrl && mcpPublicUrl !== proxy.mcpPublicUrl)) {
      setDataToConfirm(data);
      return;
    }
    await save(data);
  };

  const settingsFields = (
    <>
      <Controller
        control={control}
        name="trafficPolicy"
        render={({ field }) => (
          <Field>
            <FieldLabel>Traffic Policy</FieldLabel>
            <FieldContent>
              <RadioGroup value={field.value} onValueChange={field.onChange}>
                {TRAFFIC_POLICY_CHOICES.map((choice) => {
                  const id = `traffic-policy-${choice.value}`;

                  return (
                    <FieldLabel key={choice.value} htmlFor={id} variant="av">
                      <Field orientation="horizontal">
                        <FieldContent>
                          <FieldTitle>{choice.title}</FieldTitle>
                          <FieldDescription>{choice.description}</FieldDescription>
                        </FieldContent>
                        <RadioGroupItem id={id} value={choice.value} />
                      </Field>
                    </FieldLabel>
                  );
                })}
              </RadioGroup>
            </FieldContent>
          </Field>
        )}
      />
      {isServiceHostsOnly && (
        <Controller
          control={control}
          name="allowedHosts"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel>Exceptions</FieldLabel>
              <FieldContent>
                <Input
                  {...field}
                  placeholder="registry.npmjs.org, proxy.golang.org"
                  isError={Boolean(fieldState.error)}
                />
                <FieldError>{fieldState.error?.message}</FieldError>
              </FieldContent>
            </Field>
          )}
        />
      )}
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
                  How often the proxy refreshes its configuration, in seconds. This determines how
                  long a change in these settings takes to reach a running agent.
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
    </>
  );

  const mcpFields = (
    <>
      <Controller
        control={control}
        name="mcpEndpointEnabled"
        render={({ field }) => (
          <Field orientation="horizontal">
            <FieldContent>
              <FieldLabel htmlFor="proxy-mcp-endpoint">MCP Endpoint</FieldLabel>
              <FieldDescription>
                Lets apps such as Claude and ChatGPT use your members&apos; MCP services. Start the
                proxy with <code className="font-mono text-xs">--mcp-port</code>.
              </FieldDescription>
            </FieldContent>
            <Toggle
              id="proxy-mcp-endpoint"
              variant="av"
              checked={field.value ?? false}
              onCheckedChange={(checked) => {
                field.onChange(checked);
                // Otherwise a URL typed before turning it off would be saved, or its error would block saving.
                if (!checked && !savedMcpPublicUrl) {
                  setValue("mcpPublicUrl", "");
                  clearErrors("mcpPublicUrl");
                }
              }}
            />
          </Field>
        )}
      />
      {showsMcpPublicUrl && (
        <Controller
          control={control}
          name="mcpPublicUrl"
          render={({ field, fieldState }) => (
            <Field>
              <FieldLabel htmlFor="proxy-mcp-public-url">Public URL</FieldLabel>
              <FieldContent>
                <Input
                  {...field}
                  id="proxy-mcp-public-url"
                  placeholder="https://mcp.acme.com"
                  autoComplete="off"
                  spellCheck={false}
                  isError={Boolean(fieldState.error)}
                />
                <FieldDescription>
                  {isMcpEndpointEnabled
                    ? "Apps send your members' sign-in tokens to this address. Use a domain your organization controls."
                    : "Kept for when you turn the endpoint back on. Clear it to free the URL for another proxy."}
                </FieldDescription>
                <FieldError>{fieldState.error?.message}</FieldError>
              </FieldContent>
            </Field>
          )}
        />
      )}
    </>
  );

  const confirmation = (() => {
    if (!dataToConfirm) return null;
    const mcpPublicUrl = dataToConfirm.mcpPublicUrl
      ? toMcpOrigin(dataToConfirm.mcpPublicUrl)
      : null;
    // A changed URL disconnects apps for good, while turning off only pauses them, so it wins when both happen.
    if (proxy?.mcpPublicUrl && mcpPublicUrl !== proxy.mcpPublicUrl) {
      const description = "Apps connected through the old URL stop working.";
      return mcpPublicUrl
        ? { title: "Change MCP URL?", description, action: "Change URL" }
        : { title: "Clear MCP URL?", description, action: "Clear URL" };
    }
    const url = proxy?.mcpEndpoint?.url ?? proxy?.mcpPublicUrl ?? "this proxy";
    return {
      title: "Turn Off MCP Endpoint?",
      description: `Apps connected through ${url} stop working until you turn it back on.`,
      action: "Turn Off"
    };
  })();

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent>
        {/* DialogContent spaces its own children; the form is the only one, so it has to carry the layout. */}
        <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-6">
          <DialogHeader>
            <DialogTitle>{isUpdate ? "Edit Settings" : "Create Proxy"}</DialogTitle>
            <DialogDescription>
              Configure how this proxy handles your agents&apos; requests.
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
                    <Input {...field} placeholder="egress-1" isError={Boolean(fieldState.error)} />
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
                      placeholder="Egress for the staging cluster"
                      isError={Boolean(fieldState.error)}
                    />
                    <FieldError>{fieldState.error?.message}</FieldError>
                  </FieldContent>
                </Field>
              )}
            />
            {shownProxy ? (
              <>
                {settingsFields}
                {mcpFields}
              </>
            ) : (
              <>
                {mcpFields}
                <AdvancedOptions control={control}>{settingsFields}</AdvancedOptions>
              </>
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
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="av" isPending={isSubmitting || isSaving}>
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
              <AlertDialogTitle>{confirmation?.title}</AlertDialogTitle>
              <AlertDialogDescription>{confirmation?.description}</AlertDialogDescription>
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
                {confirmation?.action}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
};
