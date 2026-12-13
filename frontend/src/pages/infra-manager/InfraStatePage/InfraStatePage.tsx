import { useState } from "react";
import { Controller, useForm } from "react-hook-form";
import {
  DatabaseIcon,
  EyeIcon,
  EyeOffIcon,
  LockIcon,
  MoreHorizontalIcon,
  RotateCcwIcon,
  SearchIcon,
  UnlockIcon
} from "lucide-react";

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
  CardAction,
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Field,
  FieldContent,
  FieldLabel,
  IconButton,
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
import { useOrganization, useProject, useUser } from "@app/context";
import {
  formatInfraBytes,
  formatInfraRelativeTime,
  infraManagerActions,
  InfraStateBackendType,
  TInfraResource,
  TInfraStateVersion,
  useInfraWorkspace
} from "@app/hooks/api/infraManager";
import { ProjectType } from "@app/hooks/api/projects/types";

const LockDialog = ({
  isOpen,
  onOpenChange
}: {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}) => {
  const { projectId } = useProject();
  const { user } = useUser();
  const { control, handleSubmit, reset } = useForm({ defaultValues: { reason: "" } });
  const close = () => {
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : close())}>
      <DialogContent className="max-w-lg">
        <form
          className="flex flex-col gap-6"
          onSubmit={handleSubmit(({ reason }) => {
            infraManagerActions.lock(projectId, user.email ?? user.username, reason.trim());
            createNotification({ text: "State locked", type: "success" });
            close();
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
  const { projectId } = useProject();
  const { currentOrg } = useOrganization();
  const { user } = useUser();
  const { resources, outputs, stateVersions, settings } = useInfraWorkspace(projectId);
  const [search, setSearch] = useState("");
  const [isLockOpen, setIsLockOpen] = useState(false);
  const [resource, setResource] = useState<TInfraResource | null>(null);
  const [rollbackTo, setRollbackTo] = useState<TInfraStateVersion | null>(null);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());

  const { lock, stateBackend } = settings;
  const current = stateVersions[0];
  const term = search.trim().toLowerCase();
  const displayed = resources.filter((r) => !term || r.address.toLowerCase().includes(term));

  return (
    <div className="mx-auto mb-6 flex w-full max-w-8xl flex-col gap-5">
      <PageTitle title="State" />
      <PageHeader
        scope={ProjectType.InfraManager}
        icon={DatabaseIcon}
        title="State"
        description="The resources this project manages, its outputs, and every version of its state."
      >
        {lock ? (
          <Button
            variant="outline"
            onClick={() => {
              infraManagerActions.unlock(projectId);
              createNotification({ text: "State unlocked", type: "success" });
            }}
          >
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

      {lock && (
        <Alert variant="warning">
          <LockIcon />
          <AlertTitle>
            Locked by {lock.lockedBy} {formatInfraRelativeTime(lock.lockedAt).toLowerCase()}
          </AlertTitle>
          <AlertDescription>
            <p>{lock.reason || "No reason given."} Runs can&apos;t start until it is unlocked.</p>
            <AlertAction>
              <Button
                variant="outline"
                size="sm"
                onClick={() => infraManagerActions.unlock(projectId)}
              >
                Unlock
              </Button>
            </AlertAction>
          </AlertDescription>
        </Alert>
      )}

      <Card>
        <CardContent>
          <DetailGroup className="grid grid-cols-2 gap-x-8 gap-y-4 lg:grid-cols-5">
            <Detail>
              <DetailLabel>Serial</DetailLabel>
              <DetailValue>{current ? `#${current.serial}` : "-"}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel>Resources</DetailLabel>
              <DetailValue>{resources.length}</DetailValue>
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
                Values your configuration exports. Sensitive ones stay hidden until revealed.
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
                  {outputs.map((output) => {
                    const isHidden = output.sensitive && !revealed.has(output.name);
                    return (
                      <TableRow key={output.name}>
                        <TableCell className="font-mono text-sm">
                          <span className="flex items-center gap-2">
                            {output.name}
                            {output.sensitive && <Badge variant="neutral">Sensitive</Badge>}
                          </span>
                        </TableCell>
                        <TableCell className="text-muted">{output.type}</TableCell>
                        <TableCell className="font-mono text-xs break-all whitespace-normal">
                          {isHidden ? "••••••••••••" : output.value}
                        </TableCell>
                        <TableCell variant="action">
                          <span className="flex items-center justify-end gap-1">
                            {output.sensitive && (
                              <IconButton
                                variant="ghost"
                                size="xs"
                                aria-label={isHidden ? "Reveal value" : "Hide value"}
                                onClick={() =>
                                  setRevealed((previous) => {
                                    const next = new Set(previous);
                                    if (isHidden) next.add(output.name);
                                    else next.delete(output.name);
                                    return next;
                                  })
                                }
                              >
                                {isHidden ? <EyeIcon /> : <EyeOffIcon />}
                              </IconButton>
                            )}
                            <CopyButton value={output.value} ariaLabel={`Copy ${output.name}`} />
                          </span>
                        </TableCell>
                      </TableRow>
                    );
                  })}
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
                Each apply writes a new version. Rolling back writes an earlier version as the
                newest one, without changing real infrastructure.
              </CardDescription>
              <CardAction>
                <Badge variant="neutral">Keeps the last {stateBackend.retainVersions}</Badge>
              </CardAction>
            </CardHeader>
            {stateVersions.length === 0 ? (
              <CardContent>
                <Empty className="border">
                  <EmptyHeader>
                    <EmptyTitle>No state yet</EmptyTitle>
                    <EmptyDescription>The first apply writes the first version.</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </CardContent>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Serial</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead>Created By</TableHead>
                    <TableHead>Run</TableHead>
                    <TableHead>Resources</TableHead>
                    <TableHead>Size</TableHead>
                    <TableHead>Engine</TableHead>
                    <TableHead variant="action" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {stateVersions.map((version, index) => (
                    <TableRow key={version.id} linked={Boolean(version.runId)}>
                      <TableCell>
                        <span className="flex items-center gap-2 font-mono">
                          #{version.serial}
                          {index === 0 && <Badge variant="success">Current</Badge>}
                        </span>
                      </TableCell>
                      <TableCell className="text-sm text-muted">
                        {formatInfraRelativeTime(version.createdAt)}
                      </TableCell>
                      <TableCell>{version.createdBy}</TableCell>
                      <TableCell>
                        {version.runId ? (
                          <RowLink
                            to="/organizations/$orgId/projects/infra-management/$projectId/runs/$runId"
                            params={{ orgId: currentOrg.id, projectId, runId: version.runId }}
                            className="font-mono text-xs underline"
                          >
                            {version.runId}
                          </RowLink>
                        ) : (
                          <span className="text-sm text-muted">Rollback</span>
                        )}
                      </TableCell>
                      <TableCell>{version.resourceCount}</TableCell>
                      <TableCell>{formatInfraBytes(version.sizeBytes)}</TableCell>
                      <TableCell className="text-sm text-muted">{version.engineLabel}</TableCell>
                      <TableCell variant="action">
                        {index > 0 && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <IconButton
                                variant="ghost"
                                size="xs"
                                aria-label="Open state version actions"
                              >
                                <MoreHorizontalIcon />
                              </IconButton>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent sideOffset={2} align="end">
                              <DropdownMenuItem onClick={() => setRollbackTo(version)}>
                                <RotateCcwIcon />
                                Roll Back to This Version
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Card>
        </TabsContent>
      </Tabs>

      <LockDialog isOpen={isLockOpen} onOpenChange={setIsLockOpen} />
      <ResourceSheet resource={resource} onClose={() => setResource(null)} />
      <ConfirmationAlertDialog
        isOpen={Boolean(rollbackTo)}
        onOpenChange={(isOpen) => !isOpen && setRollbackTo(null)}
        title={`Roll back to serial #${rollbackTo?.serial}`}
        description="This writes that version as the newest state. Real infrastructure isn't changed, so the next plan shows the difference."
        confirmKey="rollback"
        confirmLabel="Roll Back"
        confirmVariant="project"
        onConfirm={() => {
          if (!rollbackTo) return;
          infraManagerActions.rollbackState(projectId, rollbackTo.id, user.email ?? user.username);
          createNotification({
            text: `State rolled back to serial #${rollbackTo.serial}`,
            type: "success"
          });
          setRollbackTo(null);
        }}
      />
    </div>
  );
};
