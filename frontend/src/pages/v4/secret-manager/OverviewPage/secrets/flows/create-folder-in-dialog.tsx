import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { RadioGroup, RadioGroupCard } from "@infisical/cipher/ui/radio-group";
import { SmallText } from "@infisical/cipher/ui/text";

import {
  ProjectPermissionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import {
  getCopyDestinationFolderPaths,
  getMissingCopyFolderCreationSteps,
  getRelativeCopyPath,
  groupCopySecretsRequests,
  normalizeCopyPath
} from "@app/helpers/copySecrets";

import type { ScopeState } from "../../../../data/secrets/contract";
import { useValueLoader } from "../../bridge/values";
import type { Resource, Secret } from "../../secrets-model";
import { copyLocally, toSource, valueOfSource } from "../bulk/copy-locally";
import { useManagedBlock } from "../row-actions/permissions";
import { childPath } from "./shared";
import type { ApplyFeedback, EnvironmentOption, FlowFeedback, NewResource } from "./types";

import styles from "./flows.module.css";

type Start = "empty" | "copy";
type Folder = Extract<Resource, { kind: "folder" }>;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

export function CreateFolderInDialog({
  folder,
  environment,
  environments,
  resources,
  scopeState,
  onClose,
  onCreate,
  onApply,
  onError
}: {
  folder: Folder;
  environment: EnvironmentOption;
  environments: EnvironmentOption[];
  resources: readonly Resource[];
  scopeState: (scope: { environment: string; path: string }) => ScopeState;
  onClose: () => void;
  onCreate: (created: NewResource[], feedback: FlowFeedback) => Promise<boolean>;
  onApply: (
    update: (current: Resource[]) => Resource[],
    feedback: ApplyFeedback
  ) => Promise<boolean>;
  onError: (title: string, description?: string) => void;
}) {
  const { project } = folder;
  const folderPath = normalizeCopyPath(childPath(folder.path, folder.name));
  const blockFor = useManagedBlock(project);
  const loader = useValueLoader();
  const sources = environments.filter((option) =>
    resources.some(
      (resource) =>
        resource.kind === "folder" &&
        resource.project === project &&
        resource.environment === option.value &&
        resource.path === folder.path &&
        resource.name === folder.name
    )
  );
  const [start, setStart] = useState<Start>("empty");
  const [source, setSource] = useState(sources[0]?.value ?? "");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(true);
  const [opener] = useState(() => document.activeElement);
  const sourceLabel = sources.find((option) => option.value === source)?.label ?? source;

  const secretsIn = (env: string) =>
    resources.filter(
      (resource): resource is Secret =>
        resource.kind === "secret" &&
        resource.project === project &&
        resource.environment === env &&
        getRelativeCopyPath(resource.path, folderPath) !== null
    );
  const foldersIn = (env: string) =>
    resources.flatMap((resource) =>
      resource.kind === "folder" && resource.project === project && resource.environment === env
        ? [normalizeCopyPath(childPath(resource.path, resource.name))]
        : []
    );
  const all = secretsIn(source);
  const copyable = all.filter((secret) => !secret.managedBy && !secret.honeyToken);
  const skipped = all.length - copyable.length;
  const unreadable = copyable.filter((secret) => secret.value.status === "unreadable").length;
  const subfolders = foldersIn(source).filter(
    (path) => path !== folderPath && getRelativeCopyPath(path, folderPath) !== null
  );
  const sourceStates = [folderPath, ...subfolders].map((path) =>
    scopeState({ environment: source, path })
  );
  const sourceLoad =
    (sourceStates.includes("failed") &&
      `Couldn't load the secrets in ${sourceLabel} ${folderPath}`) ||
    (sourceStates.includes("loading") && `Loading the secrets in ${sourceLabel} ${folderPath}`);

  const folderBlock = blockFor(
    ProjectPermissionSub.SecretFolders,
    ProjectPermissionActions.Create,
    { environment: environment.value, secretPath: folder.path },
    "create folders here"
  );
  const copyBlock =
    (!sources.length && "No other environment has this folder") ||
    blockFor(
      ProjectPermissionSub.Secrets,
      ProjectPermissionActions.Create,
      { environment: environment.value, secretPath: folderPath },
      `create secrets in ${environment.label}`
    ) ||
    sourceLoad ||
    (unreadable
      ? `You can't read ${plural(unreadable, "value")} in ${sourceLabel} ${folderPath}`
      : undefined);
  const submitBlock = folderBlock ?? (start === "copy" ? copyBlock || undefined : undefined);

  const createEmpty = () =>
    onCreate(
      [
        {
          kind: "folder",
          project,
          environment: environment.value,
          path: folder.path,
          name: folder.name,
          description: ""
        }
      ],
      { title: `Created ${folder.name} in ${environment.label}` }
    );
  const createCopy = async () => {
    const requestGroups = groupCopySecretsRequests({
      secrets: copyable.map(toSource),
      sourceRootPath: folderPath,
      destinationRootPath: folderPath,
      includeValues: true
    });
    const folderSteps = getMissingCopyFolderCreationSteps({
      paths: [
        folderPath,
        ...getCopyDestinationFolderPaths({
          folderPaths: subfolders,
          sourceRootPath: folderPath,
          destinationRootPath: folderPath
        }),
        ...requestGroups.map(({ destinationPath }) => destinationPath)
      ],
      existingFolderPaths: foldersIn(environment.value)
    });
    const loadedValues = await loader.ensure(copyable);
    const missing = copyable.find((secret) => valueOfSource(secret, loadedValues) === undefined);
    if (missing) {
      onError(`Could not read ${missing.name}`, "Nothing was copied.");
      return false;
    }
    const run = (current: Resource[]) =>
      copyLocally({
        current,
        project,
        environment: environment.value,
        folderSteps,
        requestGroups,
        attributes: {
          value: true,
          comment: true,
          tags: true,
          metadata: true,
          skipMultilineEncoding: true
        },
        shouldOverwrite: false,
        loadedValues
      });
    const { error } = run([...resources]);
    if (error) {
      onError("Nothing was copied", error);
      return false;
    }
    return onApply((current) => run(current).next, {
      title: `Created ${folder.name} in ${environment.label}`,
      description: `Copied ${plural(copyable.length, "secret")}${subfolders.length ? ` and ${plural(subfolders.length, "subfolder")}` : ""} from ${sourceLabel}`
    });
  };

  const submit = () => {
    if (busy || submitBlock) return;
    setBusy(true);
    (start === "copy" ? createCopy() : createEmpty())
      .then((ok) => {
        if (ok) setOpen(false);
      })
      .catch(() => onError("Nothing was copied", "Could not read the source values."))
      .finally(() => setBusy(false));
  };

  const sourceField = start === "copy" && sources.length > 0 && (
    <Field label="Source">
      <Combobox
        label="Source"
        value={source}
        options={sources.map(({ value, label }) => ({ value, label }))}
        onValueChange={setSource}
      />
    </Field>
  );
  let caption = "";
  if (start === "copy" && source)
    caption = [
      `Copies ${plural(copyable.length, "secret")}${subfolders.length ? ` in ${plural(subfolders.length + 1, "folder")}` : ""}.`,
      skipped ? `Skips ${plural(skipped, "rotated or honey token secret")}.` : ""
    ]
      .filter(Boolean)
      .join(" ");

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        pending={busy}
        onCloseAutoFocus={(event) => {
          if (opener instanceof HTMLElement && opener.isConnected) {
            event.preventDefault();
            opener.focus({ focusVisible: true } as FocusOptions);
          }
          onClose();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            Create {folderPath} in {environment.label}
          </DialogTitle>
        </DialogHeader>
        <div className={styles.form}>
          <RadioGroup
            value={start}
            onValueChange={(value) => setStart(value as Start)}
            aria-label="Contents"
          >
            <RadioGroupCard value="empty" title="Empty folder" />
            <RadioGroupCard
              value="copy"
              title="Copy from an environment"
              description="One-time copy of secrets and subfolders"
              disabled={!sources.length}
            />
          </RadioGroup>
          {sourceField}
          {caption && <SmallText muted>{caption}</SmallText>}
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="ghost">
              Cancel
            </Button>
          </DialogClose>
          <Button type="button" loading={busy} disabledReason={submitBlock} onClick={submit}>
            Create folder
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
