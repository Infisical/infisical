import { useRef, useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
import { Alert } from "@infisical/cipher/ui/alert";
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
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { StatCard, StatGroup } from "@infisical/cipher/ui/stat-card";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { EmptyValue } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { Link, useParams } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  formatInfraBytes,
  formatInfraRelativeTime,
  INFRA_STATE_IMPORT_COPY,
  INFRA_STATE_MAX_BYTES,
  InfraStateBackendType,
  type TInfraOutput,
  type TInfraResource,
  type TInfraStateVersion,
  getInfraResourceListNotice
} from "@app/hooks/api/infraManager";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { useGo, v4Path } from "../../links";
import { InfraLoadError } from "../resources/load-error";
import { attempt, stackHref, useStackHeader } from "../resources/shared";

const route = v4Path(
  "/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/state"
);

const LockDialog = ({
  onLock,
  onOpenChange
}: {
  onLock: (reason: string) => void;
  onOpenChange: (open: boolean) => void;
}) => {
  const [reason, setReason] = useState("");
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Lock state</DialogTitle>
        </DialogHeader>
        <form
          id="infra-lock-state"
          onSubmit={(event) => {
            event.preventDefault();
            onLock(reason.trim());
          }}
        >
          <Field
            label="Reason"
            optional
            description="Runs that change state are blocked until you unlock it."
          >
            <Input
              value={reason}
              maxLength={255}
              placeholder="Manual state surgery"
              onChange={(event) => setReason(event.target.value)}
            />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="accent" type="submit" form="infra-lock-state" icon="lock">
            Lock state
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

const outputBadges = (output: TInfraOutput) =>
  output.sensitive ? <Badge tone="warn">Sensitive</Badge> : null;

const versionBadges = (currentId?: string) => (version: TInfraStateVersion) =>
  version.id === currentId ? <Badge tone="ok">Current</Badge> : null;

export const InfraStatePage = () => {
  const { orgId, projectId, stackId } = useParams({ from: route });
  const stack = { projectId, stackId };
  const stackHeader = useStackHeader("state");
  const go = useGo();
  const { useInfraProject, actions } = useV4Adapter("infraManager");
  const infraProject = useInfraProject(projectId, stackId);
  const { resources, outputs, stateVersions, settings } = infraProject;
  const resourceCount = infraProject.resourceCount ?? resources.length;
  const resourceListNotice = getInfraResourceListNotice(infraProject);
  const { user } = useV4Session();
  const actor = user.name || user.email;
  const [tab, setTab] = useState("resources");
  const [search, setSearch] = useState("");
  const [locking, setLocking] = useState(false);
  const [forcing, setForcing] = useState(false);
  const [viewing, setViewing] = useState<TInfraResource>();
  const current = stateVersions[0];
  const fileInput = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);
  const [overwriteFile, setOverwriteFile] = useState<File>();
  const importState = async (file: File) => {
    setImporting(true);
    await attempt(
      actions.importState(stack, file, actor),
      INFRA_STATE_IMPORT_COPY.success,
      INFRA_STATE_IMPORT_COPY.failure
    );
    setImporting(false);
  };
  const pickFile = (file: File | undefined) => {
    if (!file) return;
    if (file.size > INFRA_STATE_MAX_BYTES) {
      failed(INFRA_STATE_IMPORT_COPY.failure, new Error(INFRA_STATE_IMPORT_COPY.tooLarge));
      return;
    }
    // Until the versions have loaded, an existing state can't be ruled out, so the import is confirmed as a replacement.
    if (current || infraProject.isPending || infraProject.loadError) setOverwriteFile(file);
    else importState(file);
  };
  const lockAction = settings.lock ? (
    <Button
      variant="outline"
      icon="lock"
      onClick={() => {
        if (settings.lock?.heldBy === "run" || settings.lock?.heldBy === "member") {
          setForcing(true);
          return;
        }
        attempt(actions.unlock(stack, { force: false }), "State unlocked", "Couldn't unlock state");
      }}
    >
      Unlock state
    </Button>
  ) : (
    <Button variant="outline" icon="lock" onClick={() => setLocking(true)}>
      Lock state
    </Button>
  );
  const term = search.trim().toLowerCase();
  const visibleResources = resources.filter(
    (resource) =>
      !term ||
      [resource.address, resource.type, resource.module].join(" ").toLowerCase().includes(term)
  );

  const resourceColumns: DataTableColumn<TInfraResource>[] = [
    {
      id: "address",
      header: "Address",
      primary: true,
      grow: true,
      mono: true,
      minWidth: 280,
      text: (resource) => resource.address,
      render: (resource) => (
        <Button variant="link" underline="hover" onClick={() => setViewing(resource)}>
          {resource.address}
        </Button>
      )
    },
    { id: "type", header: "Type", mono: true, width: 240, text: (resource) => resource.type },
    { id: "module", header: "Module", mono: true, width: 200, text: (resource) => resource.module },
    { id: "provider", header: "Provider", width: 120, text: (resource) => resource.provider },
    {
      id: "updated",
      header: "Updated",
      width: 120,
      text: (resource) => formatInfraRelativeTime(resource.updatedAt)
    }
  ];

  const outputColumns: DataTableColumn<TInfraOutput>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      // v4-check-ignore mono-named-entity -- a Terraform output name is an identifier referenced in code
      mono: true,
      width: 280,
      text: (output) => output.name,
      badges: outputBadges
    },
    { id: "type", header: "Type", mono: true, width: 120, text: (output) => output.type },
    {
      id: "value",
      header: "Value",
      grow: true,
      minWidth: 320,
      // v4-check-ignore mono-named-entity -- a Terraform output value, copied verbatim into other configuration
      mono: true,
      // The API never returns a sensitive output's value, so there is nothing to reveal.
      text: (output) => (output.sensitive ? "Hidden" : output.value)
    }
  ];

  const versionColumns: DataTableColumn<TInfraStateVersion>[] = [
    {
      id: "created",
      header: "Created",
      primary: true,
      width: 160,
      text: (version) => formatInfraRelativeTime(version.createdAt),
      badges: versionBadges(current?.id)
    },
    { id: "by", header: "Created by", grow: true, text: (version) => version.createdBy },
    {
      id: "run",
      header: "Run",
      mono: true,
      width: 200,
      text: (version) => version.runId ?? "-",
      render: (version) =>
        version.runId ? (
          <Link {...go.link(stackHref(orgId, projectId, stackId, `/runs/${version.runId}`))}>
            {version.runId}
          </Link>
        ) : (
          "-"
        )
    },
    {
      id: "resources",
      header: "Resources",
      width: 120,
      text: (version) => String(version.resourceCount)
    },
    {
      id: "size",
      header: "Size",
      width: 120,
      text: (version) => formatInfraBytes(version.sizeBytes)
    }
  ];

  return (
    <TooltipProvider>
      <PageTitle title="State" />
      <Stack gap={24}>
        <PageHeader
          {...stackHeader}
          title="State"
          description="The resources this stack manages, its outputs, and every stored state version."
          actions={
            <>
              <input
                ref={fileInput}
                type="file"
                accept=".tfstate,.json,application/json"
                hidden
                aria-label="State file"
                onChange={(event) => {
                  pickFile(event.target.files?.[0]);
                  // eslint-disable-next-line no-param-reassign -- lets the same file be picked again
                  event.target.value = "";
                }}
              />
              <Button
                variant="outline"
                icon="upload"
                loading={importing}
                onClick={() => fileInput.current?.click()}
              >
                {INFRA_STATE_IMPORT_COPY.action}
              </Button>
              {lockAction}
            </>
          }
          tabs={
            <Tabs
              label="State views"
              value={tab}
              onChange={setTab}
              tabs={[
                { value: "resources", label: "Resources", count: resourceCount },
                { value: "outputs", label: "Outputs", count: outputs.length },
                { value: "versions", label: "Versions", count: stateVersions.length }
              ]}
            />
          }
        />
        <InfraLoadError message={infraProject.loadError} />
        {settings.lock && (
          <Alert tone="warn" title={`Locked by ${settings.lock.lockedBy}`}>
            {`${settings.lock.reason || "No reason given."} Locked ${formatInfraRelativeTime(settings.lock.lockedAt)}.`}
          </Alert>
        )}
        <StatGroup>
          <StatCard
            label="Last updated"
            value={current ? formatInfraRelativeTime(current.createdAt) : <EmptyValue />}
            note={current ? `By ${current.createdBy}` : undefined}
          />
          <StatCard label="Resources" value={resourceCount} />
          <StatCard
            label="Size"
            value={current ? formatInfraBytes(current.sizeBytes) : <EmptyValue />}
          />
          <StatCard
            label="Stored in"
            value={
              settings.stateBackend.type === InfraStateBackendType.Managed ? "Infisical" : "Your S3"
            }
            note={
              settings.stateBackend.type === InfraStateBackendType.S3
                ? settings.stateBackend.bucket
                : "Encrypted at rest"
            }
          />
        </StatGroup>
        {tab === "resources" && (
          <>
            {resourceListNotice && <Alert tone="info">{resourceListNotice}</Alert>}
            <FilterBar
              label="Resource filters"
              searchValue={search}
              search={
                <Input
                  icon="search"
                  aria-label="Search resources"
                  placeholder="Search by address, type or module..."
                  slashShortcut
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
              }
            />
            <DataTable
              label="Resources"
              rows={visibleResources}
              columns={resourceColumns}
              getRowId={(resource) => resource.address}
              rowLabel={(resource) => resource.address}
              // v4-check-ignore row-activate-navigates -- opens the resource sheet in place
              onRowActivate={setViewing}
              stackBelow={720}
              empty={
                term ? (
                  <NoResultsState onClear={() => setSearch("")} />
                ) : (
                  <EmptyState
                    icon="layers"
                    title="No resources yet"
                    description="Resources show here after the first apply."
                  />
                )
              }
            />
          </>
        )}
        {tab === "outputs" && (
          <DataTable
            label="Outputs"
            rows={outputs}
            columns={outputColumns}
            getRowId={(output) => output.name}
            rowLabel={(output) => output.name}
            stackBelow={720}
            rowActions={{
              inline: [
                {
                  label: "Copy value",
                  icon: "copy",
                  disabledReason: (output) =>
                    output.sensitive
                      ? "A sensitive output's value is only in the raw state"
                      : undefined,
                  onSelect: (output) => {
                    navigator.clipboard
                      .writeText(output.value)
                      .then(() => saved(`Copied ${output.name}`))
                      .catch(() => failed("Couldn't copy the value"));
                  }
                }
              ]
            }}
            empty={
              <EmptyState
                icon="braces"
                title="No outputs"
                description="Output values declared in your configuration show here."
              />
            }
          />
        )}
        {tab === "versions" && (
          <DataTable
            label="State versions"
            rows={stateVersions}
            columns={versionColumns}
            getRowId={(version) => version.id}
            rowLabel={(version) => `Version from ${formatInfraRelativeTime(version.createdAt)}`}
            stackBelow={720}
            empty={
              <EmptyState
                icon="history"
                title="No state versions"
                description="Each apply stores a new version. To bring a project you already manage elsewhere, import its state file."
              />
            }
          />
        )}
        {tab === "versions" && infraProject.hasMoreStateVersions && (
          <Button
            variant="outline"
            loading={infraProject.isLoadingMoreStateVersions}
            onClick={infraProject.loadMoreStateVersions}
          >
            Load older versions
          </Button>
        )}
      </Stack>
      {locking && (
        <LockDialog
          onOpenChange={setLocking}
          onLock={(reason) => {
            attempt(actions.lock(stack, actor, reason), "State locked", "Couldn't lock state");
            setLocking(false);
          }}
        />
      )}
      <AlertDialog
        open={Boolean(overwriteFile)}
        onOpenChange={(open) => !open && setOverwriteFile(undefined)}
      >
        <AlertDialogContent tone="danger" icon="upload" confirmText="import">
          <AlertDialogHeader>
            <AlertDialogTitle>{INFRA_STATE_IMPORT_COPY.overwriteTitle}</AlertDialogTitle>
            <AlertDialogDescription>
              {INFRA_STATE_IMPORT_COPY.overwriteDescription(overwriteFile?.name ?? "")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (overwriteFile) importState(overwriteFile);
                setOverwriteFile(undefined);
              }}
            >
              {INFRA_STATE_IMPORT_COPY.action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={forcing} onOpenChange={setForcing}>
        <AlertDialogContent tone="danger" confirmText="unlock">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Force unlock the state locked by ${settings.lock?.lockedBy ?? ""}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {settings.lock?.heldBy === "run"
                ? "A run holds this lock. Forcing it ends that run as failed, and an apply it had started can leave resources that the state doesn't record."
                : "Another member holds this lock. Forcing it lets runs start again before they have finished what they locked it for."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                attempt(
                  actions.unlock(stack, { force: true }),
                  "State unlocked",
                  "Couldn't force unlock state"
                );
                setForcing(false);
              }}
            >
              Force unlock
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Sheet open={Boolean(viewing)} onOpenChange={(open) => !open && setViewing(undefined)}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{viewing?.name}</SheetTitle>
            <SheetDescription>{viewing?.address}</SheetDescription>
          </SheetHeader>
          <SheetBody>
            {viewing && (
              <DataList
                variant="props"
                density="compact"
                items={[
                  ["Type", viewing.type],
                  ["Provider", viewing.provider],
                  ["Module", viewing.module],
                  ["Updated", formatInfraRelativeTime(viewing.updatedAt)],
                  ...Object.entries(viewing.attributes).map(([key, value]) => [key, value] as const)
                ]}
              />
            )}
          </SheetBody>
        </SheetContent>
      </Sheet>
    </TooltipProvider>
  );
};
