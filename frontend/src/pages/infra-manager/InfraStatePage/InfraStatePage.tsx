import { useRef, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { DatabaseIcon, LockIcon, SearchIcon, UnlockIcon, UploadIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { PageTitle } from "@app/components/PageTitle";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmationAlertDialog,
  CopyButton,
  Detail,
  DetailGroup,
  DetailLabel,
  DetailValue,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Field,
  FieldContent,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  PageHeader,
  RowLink,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from "@app/components/v3";
import { useOrganization, useUser } from "@app/context";
import {
  formatInfraBytes,
  formatInfraRelativeTime,
  INFRA_STATE_IMPORT_COPY,
  INFRA_STATE_MAX_BYTES,
  infraManagerActions,
  InfraStateBackendType,
  TInfraResource,
  useInfraProject,
  getInfraResourceListNotice
} from "@app/hooks/api/infraManager";
import { ProjectType } from "@app/hooks/api/projects/types";

import { InfraLoadError } from "../components/InfraLoadError";
import { runInfraAction } from "../components/runInfraAction";
import { StackNav } from "../components/StackNav";
import { useInfraStackRef } from "../components/useInfraScope";

const LockDialog = ({
  isOpen,
  onOpenChange
}: {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}) => {
  const stack = useInfraStackRef();
  const { user } = useUser();
  const {
    control,
    handleSubmit,
    reset,
    formState: { isSubmitting }
  } = useForm({ defaultValues: { reason: "" } });
  const close = () => {
    if (isSubmitting) return;
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : close())}>
      <DialogContent className="max-w-lg">
        <form
          className="flex flex-col gap-6"
          onSubmit={handleSubmit(async ({ reason }) => {
            const isLocked = await runInfraAction(
              infraManagerActions.lock(stack, user.email ?? user.username, reason.trim()),
              "State locked",
              "Couldn't lock state"
            );
            if (!isLocked) return;
            reset();
            onOpenChange(false);
          })}
        >
          <DialogHeader>
            <DialogTitle>Lock State</DialogTitle>
            <DialogDescription>
              No run can plan or apply while state is locked. Anyone who can edit this project can
              unlock it.
            </DialogDescription>
          </DialogHeader>
          <Controller
            control={control}
            name="reason"
            render={({ field }) => (
              <Field>
                <FieldLabel htmlFor="infra-lock-reason">Reason (optional)</FieldLabel>
                <FieldContent>
                  <Input
                    {...field}
                    id="infra-lock-reason"
                    placeholder="Migrating the database by hand"
                    autoComplete="off"
                  />
                </FieldContent>
              </Field>
            )}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="project">
              Lock State
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};

const ResourceSheet = ({
  resource,
  onClose
}: {
  resource: TInfraResource | null;
  onClose: () => void;
}) => (
  <Sheet open={Boolean(resource)} onOpenChange={(open) => !open && onClose()}>
    <SheetContent>
      <SheetHeader>
        <SheetTitle className="font-mono text-base">{resource?.address}</SheetTitle>
        <SheetDescription>{resource?.provider}</SheetDescription>
      </SheetHeader>
      {resource && (
        <div className="flex flex-col gap-5 overflow-y-auto p-4">
          <DetailGroup className="grid grid-cols-2 gap-4">
            <Detail>
              <DetailLabel>Type</DetailLabel>
              <DetailValue>{resource.type}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Module</DetailLabel>
              <DetailValue>{resource.module}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Last Changed</DetailLabel>
              <DetailValue>{formatInfraRelativeTime(resource.updatedAt)}</DetailValue>
            </Detail>
          </DetailGroup>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Attribute</TableHead>
                <TableHead>Value</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {Object.entries(resource.attributes).map(([key, value]) => (
                <TableRow key={key}>
                  <TableCell className="font-mono text-xs">{key}</TableCell>
                  <TableCell className="font-mono text-xs break-all whitespace-normal">
                    {value}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </SheetContent>
  </Sheet>
);

export const InfraStatePage = () => {
  const stack = useInfraStackRef();
  const { projectId, stackId } = stack;
  const { currentOrg } = useOrganization();
  const { user } = useUser();
  const fileInput = useRef<HTMLInputElement>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [overwriteFile, setOverwriteFile] = useState<File | null>(null);
  const infraProject = useInfraProject(projectId, stackId);
  const { resources, outputs, stateVersions, settings } = infraProject;
  const resourceCount = infraProject.resourceCount ?? resources.length;
  const resourceListNotice = getInfraResourceListNotice(infraProject);
  const [search, setSearch] = useState("");
  const [isLockOpen, setIsLockOpen] = useState(false);
  const [resource, setResource] = useState<TInfraResource | null>(null);
  const [isForceUnlockOpen, setIsForceUnlockOpen] = useState(false);

  const { lock, stateBackend } = settings;
  const unlock = () => {
    if (lock?.heldBy === "run" || lock?.heldBy === "member") {
      setIsForceUnlockOpen(true);
      return;
    }
    runInfraAction(
      infraManagerActions.unlock(stack, { force: false }),
      "State unlocked",
      "Couldn't unlock state"
    );
  };
  const current = stateVersions[0];
  const importState = async (file: File) => {
    setIsImporting(true);
    await runInfraAction(
      infraManagerActions.importState(stack, file, user.email ?? user.username),
      INFRA_STATE_IMPORT_COPY.success,
      INFRA_STATE_IMPORT_COPY.failure
    );
    setIsImporting(false);
  };
  const pickFile = (file: File | undefined) => {
    if (!file) return;
    if (file.size > INFRA_STATE_MAX_BYTES) {
      createNotification({
        title: INFRA_STATE_IMPORT_COPY.failure,
        text: INFRA_STATE_IMPORT_COPY.tooLarge,
        type: "error"
      });
      return;
    }
    // Until the versions have loaded, an existing state can't be ruled out, so the import is confirmed as a replacement.
    if (current || infraProject.isPending || infraProject.loadError) setOverwriteFile(file);
    else importState(file);
  };
  const term = search.trim().toLowerCase();
  const displayed = resources.filter((r) => !term || r.address.toLowerCase().includes(term));

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col gap-5">
      <PageTitle title="State" />
      <StackNav />{" "}
      <PageHeader
        scope={ProjectType.InfraManager}
        icon={DatabaseIcon}
        title="State"
        description="The resources this stack manages, its outputs, and every version of its state."
      >
        <input
          ref={fileInput}
          type="file"
          accept=".tfstate,.json,application/json"
          className="hidden"
          aria-label="State file"
          onChange={(event) => {
            pickFile(event.target.files?.[0]);
            // eslint-disable-next-line no-param-reassign -- lets the same file be picked again
            event.target.value = "";
          }}
        />
        <Button
          variant="outline"
          isPending={isImporting}
          onClick={() => fileInput.current?.click()}
        >
          <UploadIcon />
          Import State
        </Button>
        {lock ? (
          <Button variant="outline" onClick={unlock}>
            <UnlockIcon />
            Unlock State
          </Button>
        ) : (
          <Button variant="outline" onClick={() => setIsLockOpen(true)}>
            <LockIcon />
            Lock State
          </Button>
        )}
      </PageHeader>
      <InfraLoadError message={infraProject.loadError} />
      {lock && (
        <Alert variant="warning">
          <LockIcon />
          <AlertTitle>
            Locked by {lock.lockedBy} {formatInfraRelativeTime(lock.lockedAt).toLowerCase()}
          </AlertTitle>
          <AlertDescription>
            <p>{lock.reason || "No reason given."} Runs can&apos;t start until it is unlocked.</p>
            <AlertAction>
              <Button variant="outline" size="sm" onClick={unlock}>
                Unlock
              </Button>
            </AlertAction>
          </AlertDescription>
        </Alert>
      )}
      <Card>
        <CardContent>
          <DetailGroup className="grid grid-cols-2 gap-x-8 gap-y-4 lg:grid-cols-4">
            <Detail>
              <DetailLabel>Resources</DetailLabel>
              <DetailValue>{resourceCount}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Last Updated</DetailLabel>
              <DetailValue>{formatInfraRelativeTime(current?.createdAt ?? null)}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Stored In</DetailLabel>
              <DetailValue>
                {stateBackend.type === InfraStateBackendType.S3
                  ? `s3://${stateBackend.bucket}/${stateBackend.keyPrefix}`
                  : "Infisical"}
              </DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Lock</DetailLabel>
              <DetailValue>
                <Badge variant={lock ? "warning" : "success"}>{lock ? "Locked" : "Unlocked"}</Badge>
              </DetailValue>
            </Detail>
          </DetailGroup>
        </CardContent>
      </Card>
      <Tabs defaultValue="resources">
        <TabsList>
          <TabsTrigger value="resources">Resources</TabsTrigger>
          <TabsTrigger value="outputs">Outputs</TabsTrigger>
          <TabsTrigger value="versions">Versions</TabsTrigger>
        </TabsList>

        <TabsContent value="resources">
          <Card>
            <CardHeader>
              <CardTitle>Resources</CardTitle>
              <CardDescription>Everything recorded in the current state.</CardDescription>
            </CardHeader>
            {resourceListNotice && (
              <CardContent>
                <Alert variant="info">
                  <AlertDescription>{resourceListNotice}</AlertDescription>
                </Alert>
              </CardContent>
            )}
            {resources.length > 0 && (
              <CardContent>
                <InputGroup>
                  <InputGroupAddon>
                    <SearchIcon />
                  </InputGroupAddon>
                  <InputGroupInput
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search resources by address..."
                  />
                </InputGroup>
              </CardContent>
            )}
            {displayed.length === 0 ? (
              <CardContent>
                <Empty className="border">
                  <EmptyHeader>
                    <EmptyTitle>
                      {resources.length ? "No resources match your search" : "No resources yet"}
                    </EmptyTitle>
                    <EmptyDescription>
                      {resources.length
                        ? "Try a different search term."
                        : "Resources appear here after the first apply."}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </CardContent>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-1/2">Address</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Module</TableHead>
                    <TableHead>Last Changed</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {displayed.map((item) => (
                    <TableRow
                      key={item.address}
                      className="cursor-pointer"
                      onClick={() => setResource(item)}
                    >
                      <TableCell className="font-mono text-sm">{item.address}</TableCell>
                      <TableCell>{item.type}</TableCell>
                      <TableCell className="text-muted">{item.module}</TableCell>
                      <TableCell className="text-sm text-muted">
                        {formatInfraRelativeTime(item.updatedAt)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Card>
        </TabsContent>

        <TabsContent value="outputs">
          <Card>
            <CardHeader>
              <CardTitle>Outputs</CardTitle>
              <CardDescription>
                Values your configuration exports. A sensitive value is only in the raw state.
              </CardDescription>
            </CardHeader>
            {outputs.length === 0 ? (
              <CardContent>
                <Empty className="border">
                  <EmptyHeader>
                    <EmptyTitle>No outputs</EmptyTitle>
                    <EmptyDescription>
                      Outputs declared in your configuration appear here after an apply.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </CardContent>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-1/4">Name</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead className="w-1/2">Value</TableHead>
                    <TableHead variant="action" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {outputs.map((output) => (
                    <TableRow key={output.name}>
                      <TableCell className="font-mono text-sm">
                        <span className="flex items-center gap-2">
                          {output.name}
                          {output.sensitive && <Badge variant="neutral">Sensitive</Badge>}
                        </span>
                      </TableCell>
                      <TableCell className="text-muted">{output.type}</TableCell>
                      <TableCell className="font-mono text-xs break-all whitespace-normal">
                        {output.sensitive ? (
                          <span className="text-muted">Hidden</span>
                        ) : (
                          output.value
                        )}
                      </TableCell>
                      <TableCell variant="action">
                        {!output.sensitive && (
                          <CopyButton value={output.value} ariaLabel={`Copy ${output.name}`} />
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Card>
        </TabsContent>

        <TabsContent value="versions">
          <Card>
            <CardHeader>
              <CardTitle>State Versions</CardTitle>
              <CardDescription>
                Each apply or import writes a new version. Earlier versions are kept.
              </CardDescription>
            </CardHeader>
            {stateVersions.length === 0 ? (
              <CardContent>
                <Empty className="border">
                  <EmptyHeader>
                    <EmptyTitle>No state yet</EmptyTitle>
                    <EmptyDescription>
                      The first apply writes the first version. To bring a project you already
                      manage elsewhere, import its state file.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </CardContent>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Created</TableHead>
                    <TableHead>Created By</TableHead>
                    <TableHead>Run</TableHead>
                    <TableHead>Resources</TableHead>
                    <TableHead>Size</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {stateVersions.map((version, index) => (
                    <TableRow key={version.id} linked={Boolean(version.runId)}>
                      <TableCell>
                        <span className="flex items-center gap-2">
                          {formatInfraRelativeTime(version.createdAt)}
                          {index === 0 && <Badge variant="success">Current</Badge>}
                        </span>
                      </TableCell>
                      <TableCell>{version.createdBy}</TableCell>
                      <TableCell>
                        {version.runId ? (
                          <RowLink
                            to="/organizations/$orgId/projects/infra-management/$projectId/stacks/$stackId/runs/$runId"
                            params={{
                              orgId: currentOrg.id,
                              projectId,
                              stackId,
                              runId: version.runId
                            }}
                            className="font-mono text-xs underline"
                          >
                            {version.runId}
                          </RowLink>
                        ) : (
                          <span className="text-sm text-muted">-</span>
                        )}
                      </TableCell>
                      <TableCell>{version.resourceCount}</TableCell>
                      <TableCell>{formatInfraBytes(version.sizeBytes)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            {infraProject.hasMoreStateVersions && (
              <CardContent>
                <Button
                  variant="outline"
                  isPending={infraProject.isLoadingMoreStateVersions}
                  onClick={infraProject.loadMoreStateVersions}
                >
                  Load Older Versions
                </Button>
              </CardContent>
            )}
          </Card>
        </TabsContent>
      </Tabs>
      <LockDialog isOpen={isLockOpen} onOpenChange={setIsLockOpen} />
      <ResourceSheet resource={resource} onClose={() => setResource(null)} />
      <ConfirmationAlertDialog
        isOpen={Boolean(overwriteFile)}
        onOpenChange={(open) => !open && setOverwriteFile(null)}
        title={INFRA_STATE_IMPORT_COPY.overwriteTitle}
        description={INFRA_STATE_IMPORT_COPY.overwriteDescription(overwriteFile?.name ?? "")}
        confirmKey="import"
        confirmLabel="Import State"
        confirmVariant="danger"
        onConfirm={() => {
          if (overwriteFile) importState(overwriteFile);
          setOverwriteFile(null);
        }}
      />
      <ConfirmationAlertDialog
        isOpen={isForceUnlockOpen}
        onOpenChange={setIsForceUnlockOpen}
        title={`Force unlock the state locked by ${lock?.lockedBy ?? ""}`}
        description={
          lock?.heldBy === "run"
            ? "A run holds this lock. Forcing it ends that run as failed, and an apply it had started can leave resources that the state doesn't record."
            : "Another member holds this lock. Forcing it lets runs start again before they have finished what they locked it for."
        }
        confirmKey="unlock"
        confirmLabel="Force Unlock"
        confirmVariant="danger"
        onConfirm={() => {
          runInfraAction(
            infraManagerActions.unlock(stack, { force: true }),
            "State unlocked",
            "Couldn't force unlock state"
          );
          setIsForceUnlockOpen(false);
        }}
      />
    </div>
  );
};
