import { useMemo, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { AxiosError } from "axios";
import { FolderIcon, InfoIcon, Key, LayersIcon } from "lucide-react";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import {
  Badge,
  Button,
  Combobox,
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
  Item,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
  SecretPathInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { useOrganization, useProject, useSubscription } from "@app/context";
import { useCreateSecretImport, useGetSecretApprovalPolicyOfABoard } from "@app/hooks/api";
import { useListProjectFolderGrantsReceived } from "@app/hooks/api/projectFolderGrants";

const typeSchema = z.object({
  environment: z.object({ name: z.string(), slug: z.string() }),
  secretPath: z
    .string()
    .trim()
    .transform((val) =>
      typeof val === "string" && val.at(-1) === "/" && val.length > 1 ? val.slice(0, -1) : val
    ),
  isReplication: z.boolean().default(false)
});

type TFormSchema = z.infer<typeof typeSchema>;

type ImportSource = "this-project" | "another-project";

type Props = {
  environment: string;
  projectId: string;
  secretPath?: string;
  isOpen?: boolean;
  onClose: () => void;
  onTogglePopUp: (isOpen: boolean) => void;
  onUpgradePlan: () => void;
};

export const CreateSecretImportForm = ({
  environment,
  projectId,
  secretPath = "/",
  isOpen,
  onClose,
  onTogglePopUp,
  onUpgradePlan
}: Props) => {
  const {
    handleSubmit,
    control,
    reset,
    watch,
    formState: { isSubmitting, errors }
  } = useForm<TFormSchema>({
    resolver: zodResolver(typeSchema),
    defaultValues: { secretPath: "/", isReplication: false }
  });

  const { currentProject } = useProject();
  const { currentOrg } = useOrganization();
  const environments = currentProject?.environments || [];
  const selectedEnvironment = watch("environment");
  const { subscription } = useSubscription();

  const { mutateAsync: createSecretImport, isPending: isCreatingImport } = useCreateSecretImport();

  const {
    data: destinationPolicy,
    isLoading: isLoadingPolicy,
    isError: isPolicyError
  } = useGetSecretApprovalPolicyOfABoard({
    projectId,
    environment,
    secretPath,
    options: { enabled: Boolean(isOpen) }
  });
  const enforcingPolicy = destinationPolicy?.enforceOnSecretImports ? destinationPolicy : undefined;
  // the choice only matters where a change policy covers the destination. when the lookup fails, offer it anyway
  // and let the server refuse an import the policy does not allow.
  const isReplicationChoiceShown = Boolean(destinationPolicy) || isPolicyError;

  const canCrossProjectShare =
    subscription?.crossProjectSecretSharing && currentOrg?.allowCrossProjectSecretSharing;

  const { data: receivedGrants = [] } = useListProjectFolderGrantsReceived(
    canCrossProjectShare ? projectId : ""
  );

  const showSourceStep = receivedGrants.length > 0;

  const [importSource, setImportSource] = useState<ImportSource>("this-project");

  const [selectedSourceProjectId, setSelectedSourceProjectId] = useState<string | null>(null);
  const [selectedEnvironmentSlug, setSelectedEnvironmentSlug] = useState<string | null>(null);
  const [selectedSecretPath, setSelectedSecretPath] = useState<string | null>(null);

  const uniqueSourceProjects = useMemo(() => {
    const seen = new Set<string>();
    return receivedGrants.filter((g) => {
      if (seen.has(g.sourceProjectId)) return false;
      seen.add(g.sourceProjectId);
      return true;
    });
  }, [receivedGrants]);

  const grantsForSelectedProject = useMemo(
    () => receivedGrants.filter((g) => g.sourceProjectId === selectedSourceProjectId),
    [receivedGrants, selectedSourceProjectId]
  );

  const uniqueEnvironmentsForProject = useMemo(() => {
    const seen = new Set<string>();
    return grantsForSelectedProject.filter((g) => {
      if (seen.has(g.environmentSlug)) return false;
      seen.add(g.environmentSlug);
      return true;
    });
  }, [grantsForSelectedProject]);

  const grantsForSelectedEnv = useMemo(
    () => grantsForSelectedProject.filter((g) => g.environmentSlug === selectedEnvironmentSlug),
    [grantsForSelectedProject, selectedEnvironmentSlug]
  );

  const selectedGrant = useMemo(
    () => grantsForSelectedEnv.find((g) => g.secretPath === selectedSecretPath) ?? null,
    [grantsForSelectedEnv, selectedSecretPath]
  );

  const handleClose = () => {
    reset();
    setImportSource("this-project");
    setSelectedSourceProjectId(null);
    setSelectedEnvironmentSlug(null);
    setSelectedSecretPath(null);
    onClose();
  };

  const handleToggle = (open: boolean) => {
    if (!open) handleClose();
    else onTogglePopUp(open);
  };

  const handleFormSubmit = async ({
    environment: importedEnv,
    secretPath: importedSecPath,
    isReplication: isReplicationSelected
  }: TFormSchema) => {
    const isReplication =
      Boolean(enforcingPolicy) || (isReplicationChoiceShown && isReplicationSelected);
    try {
      if (isReplication && !subscription?.secretApproval) {
        onUpgradePlan();
        return;
      }

      await createSecretImport({
        environment,
        projectId,
        path: secretPath,
        isReplication,
        import: {
          environment: importedEnv.slug,
          path: importedSecPath
        }
      });
      handleClose();
      if (enforcingPolicy) {
        createNotification({
          type: "success",
          text: `Import created. The policy ${enforcingPolicy.name} requires approval for imported secrets, so its values arrive as a change request.`
        });
        return;
      }
      createNotification({
        type: "success",
        text: `Successfully linked. ${isReplication ? "Please refresh the dashboard to view changes" : ""}`
      });
    } catch (err) {
      console.error(err);
      const axiosError = err as AxiosError;
      if (axiosError?.response?.status === 401) {
        createNotification({
          text: "You do not have access to the selected environment/path",
          type: "error"
        });
      }
    }
  };

  const renderThisProjectForm = () => (
    <form onSubmit={handleSubmit(handleFormSubmit)} className="space-y-4">
      <Controller
        control={control}
        name="environment"
        render={({ field }) => {
          const selectedItem = environments.find((e) => e.slug === field.value?.slug);
          return (
            <Field>
              <FieldLabel htmlFor="secret-import-environment">Source Environment</FieldLabel>
              <FieldContent>
                <Combobox
                  id="secret-import-environment"
                  isClearable={false}
                  options={environments}
                  getOptionLabel={(option) => option.name}
                  getOptionValue={(option) => option.slug}
                  getOptionKeywords={(option) => [option.slug]}
                  placeholder="Select environment..."
                  value={selectedItem || null}
                  onValueChange={field.onChange}
                />
              </FieldContent>
              <FieldError>{errors.environment?.message}</FieldError>
            </Field>
          );
        }}
      />
      <Controller
        control={control}
        name="secretPath"
        render={({ field }) => (
          <Field>
            <FieldLabel>Source Secret Path</FieldLabel>
            <FieldContent>
              <SecretPathInput {...field} environment={selectedEnvironment?.slug} />
            </FieldContent>
            <FieldError>{errors.secretPath?.message}</FieldError>
          </Field>
        )}
      />
      {isReplicationChoiceShown && (
        <Controller
          name="isReplication"
          control={control}
          render={({ field: { value, onChange } }) => {
            const isRespectingPolicies = Boolean(enforcingPolicy) || value;
            const replicationSelect = (
              <Select
                value={isRespectingPolicies ? "true" : "false"}
                onValueChange={(val) => onChange(val === "true")}
                disabled={Boolean(enforcingPolicy)}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="false">Ignore secret approval policies</SelectItem>
                  <SelectItem value="true">Respect secret approval policies</SelectItem>
                </SelectContent>
              </Select>
            );

            const getDescription = () => {
              if (enforcingPolicy)
                return "Secrets from the source are sent to the destination as change requests. Nothing is imported until a request is approved.";

              if (!value)
                return "Secrets from the source location will be imported to the selected destination immediately, ignoring any approval policies at the destination.";

              return destinationPolicy
                ? `Secrets from the source are sent to the destination as change requests for the policy ${destinationPolicy.name}. Nothing is imported until a request is approved.`
                : "Secrets from the source will be automatically sent to the destination. If approval policies exist at the destination, the secrets will be sent as approval requests instead of being applied immediately.";
            };

            return (
              <Field>
                <FieldContent>
                  {enforcingPolicy ? (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="block w-full">{replicationSelect}</span>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-sm">
                        The policy {enforcingPolicy.name} requires approval for imported secrets in
                        this folder.
                      </TooltipContent>
                    </Tooltip>
                  ) : (
                    replicationSelect
                  )}
                </FieldContent>
                <FieldDescription>{getDescription()}</FieldDescription>
              </Field>
            );
          }}
        />
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={handleClose}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant="project"
          isPending={isSubmitting}
          isDisabled={isSubmitting || isLoadingPolicy}
        >
          Create Import
        </Button>
      </DialogFooter>
    </form>
  );

  const renderAnotherProjectForm = () => {
    const sourceProjectOptions = uniqueSourceProjects.map((g) => ({
      label: g.sourceProjectName,
      value: g.sourceProjectId
    }));

    const environmentOptions = uniqueEnvironmentsForProject.map((g) => ({
      label: g.environmentName,
      value: g.environmentSlug
    }));

    const folderOptions = grantsForSelectedEnv.map((g) => ({
      label: g.secretPath,
      value: g.secretPath
    }));

    return (
      <div className="space-y-4">
        <Field>
          <FieldLabel htmlFor="secret-import-source-project">Source Project</FieldLabel>
          <FieldContent>
            <Combobox
              id="secret-import-source-project"
              isClearable={false}
              options={sourceProjectOptions}
              getOptionLabel={(o) => o.label}
              getOptionValue={(o) => o.value}
              placeholder="Select project..."
              value={
                selectedSourceProjectId
                  ? (sourceProjectOptions.find((o) => o.value === selectedSourceProjectId) ?? null)
                  : null
              }
              onValueChange={(option) => {
                setSelectedSourceProjectId(option.value);
                setSelectedEnvironmentSlug(null);
                setSelectedSecretPath(null);
              }}
            />
          </FieldContent>
        </Field>

        <Field>
          <FieldLabel htmlFor="secret-import-source-environment">Source Environment</FieldLabel>
          <FieldContent>
            <Combobox
              id="secret-import-source-environment"
              isClearable={false}
              options={environmentOptions}
              getOptionLabel={(o) => o.label}
              getOptionValue={(o) => o.value}
              getOptionKeywords={(o) => [o.value]}
              placeholder="Select environment..."
              isDisabled={!selectedSourceProjectId}
              value={
                selectedEnvironmentSlug
                  ? (environmentOptions.find((o) => o.value === selectedEnvironmentSlug) ?? null)
                  : null
              }
              onValueChange={(option) => {
                setSelectedEnvironmentSlug(option.value);
                setSelectedSecretPath(null);
              }}
            />
          </FieldContent>
        </Field>

        <Field>
          <FieldLabel htmlFor="secret-import-source-folder">Source Folder Path</FieldLabel>
          <FieldContent>
            <Combobox
              id="secret-import-source-folder"
              isClearable={false}
              options={folderOptions}
              getOptionLabel={(o) => o.label}
              getOptionValue={(o) => o.value}
              placeholder="Select folder..."
              isDisabled={!selectedEnvironmentSlug}
              value={
                selectedSecretPath
                  ? (folderOptions.find((o) => o.value === selectedSecretPath) ?? null)
                  : null
              }
              onValueChange={(option) => setSelectedSecretPath(option.value)}
            />
          </FieldContent>
        </Field>

        {selectedGrant && (
          <Item variant="outline">
            <ItemMedia className="flex h-9 w-9 items-center justify-center rounded-md bg-surface-hover">
              <Key className="size-4 text-warning" />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>
                <span className="text-warning">{selectedGrant.secretCount} secrets</span> will be
                imported
              </ItemTitle>
              <ItemDescription>
                {selectedGrant.sourceProjectName} &middot; {selectedGrant.environmentName} &middot;{" "}
                {selectedGrant.secretPath}
              </ItemDescription>
            </ItemContent>
          </Item>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={handleClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="project"
            isDisabled={!selectedGrant}
            isPending={isCreatingImport}
            onClick={async () => {
              if (!selectedGrant) return;
              try {
                await createSecretImport({
                  environment,
                  projectId,
                  path: secretPath,
                  import: {
                    sourceProjectId: selectedGrant.sourceProjectId,
                    environment: selectedGrant.environmentSlug,
                    path: selectedGrant.secretPath
                  }
                });
                handleClose();
                createNotification({ type: "success", text: "Successfully linked secrets." });
              } catch (err) {
                console.error(err);
                const axiosError = err as AxiosError;
                if (axiosError?.response?.status === 401) {
                  createNotification({
                    text: "You do not have access to the selected environment/path",
                    type: "error"
                  });
                }
              }
            }}
          >
            Create Import
          </Button>
        </DialogFooter>
      </div>
    );
  };

  return (
    <Dialog open={isOpen} onOpenChange={handleToggle}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Add Secret Import</DialogTitle>
          <DialogDescription>
            Import secrets from this project or from another project that has granted you access.
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 items-center gap-2 text-sm">
          <span className="shrink-0 text-muted">Import into</span>
          <Badge variant="neutral" isTruncatable>
            <LayersIcon />
            <span className="truncate">
              {environments.find((env) => env.slug === environment)?.name ?? environment}
            </span>
          </Badge>
          <FolderIcon className="size-3.5 shrink-0 text-folder" />
          <span className="truncate">{secretPath}</span>
        </div>
        {showSourceStep ? (
          <Tabs
            value={importSource}
            onValueChange={(val) => {
              setImportSource(val as ImportSource);
              setSelectedSourceProjectId(null);
              setSelectedEnvironmentSlug(null);
              setSelectedSecretPath(null);
            }}
          >
            <div className="mx-auto flex items-center gap-2">
              <TabsList className="w-fit">
                <TabsTrigger value="this-project">This Project</TabsTrigger>
                <TabsTrigger value="another-project">Another Project</TabsTrigger>
              </TabsList>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="flex cursor-default items-center">
                    <InfoIcon size={16} className="text-muted" />
                  </span>
                </TooltipTrigger>
                <TooltipContent side="right" align="start" className="max-w-sm">
                  <p className="mb-2 text-label">
                    You can import secrets into your project in one of two ways:
                  </p>
                  <ul className="ml-3.5 flex list-disc flex-col gap-y-4">
                    <li className="text-foreground-secondary">
                      <strong className="font-medium text-foreground">This Project</strong> —
                      Inherit secrets from another environment or folder within{" "}
                      <strong className="font-medium text-foreground">
                        {currentProject?.name ?? "this project"}
                      </strong>
                      .
                      <p className="mt-2">
                        Recommended when you want to reuse secrets across environments or folders in
                        the same project.
                      </p>
                    </li>
                    <li className="text-foreground-secondary">
                      <strong className="font-medium text-foreground">Another Project</strong> —
                      Import a folder or environment from a different project that has granted
                      access to this one.
                      <p className="mt-2">
                        Recommended when secrets are managed centrally and shared across multiple
                        projects.
                      </p>
                    </li>
                  </ul>
                </TooltipContent>
              </Tooltip>
            </div>
            <TabsContent value="this-project">{renderThisProjectForm()}</TabsContent>
            <TabsContent value="another-project">{renderAnotherProjectForm()}</TabsContent>
          </Tabs>
        ) : (
          renderThisProjectForm()
        )}
      </DialogContent>
    </Dialog>
  );
};
