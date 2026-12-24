import { type ReactNode, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Checkbox } from "@infisical/cipher/ui/checkbox";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { FieldError } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Spinner } from "@infisical/cipher/ui/spinner";
import { Switch } from "@infisical/cipher/ui/switch";
import { SmallText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import {
  ProjectPermissionSecretActions,
  ProjectPermissionSecretRotationActions,
  ProjectPermissionSecretSyncActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import type { TItemMove } from "@app/helpers/secretSyncCoverage";
import { SECRET_SYNC_MAP } from "@app/helpers/secretSyncs";
import type { FolderMoveBlockedDestination } from "@app/hooks/api/dashboard/queries";
import type { FolderMoveBlockingType } from "@app/hooks/api/dashboard/types";
import { wasErrorReported } from "@app/hooks/api/reactQuery";
import type { SecretRotation } from "@app/hooks/api/secretRotationsV2/enums";
import { groupBy } from "@app/lib/fn/array";

import { useProjectPermission } from "../../../../access/permissions";
import { errorMessage, failed } from "../../../../access/toast";
import { useV4Adapter } from "../../../../data/adapters";
import { useV4Session } from "../../../../data/session/contract";
import { useGo } from "../../../../links";
import { syncHref } from "../../../IntegrationsPage/secret-syncs/model";
import type { Resource } from "../../secrets-model";
import { childPath } from "../flows/shared";
import type { ApplyFeedback, EnvironmentOption, FlowFeedback } from "../flows/types";
import { useManagedBlock } from "../row-actions/permissions";
import type { OverlayHostProps } from "../row-actions/types";
import { isPathInsideFolder, moveFolderResources, planSecretMove } from "./move-resources";

import styles from "./bulk-dialogs.module.css";

export { isPathInsideFolder, moveFolderResources } from "./move-resources";

type Of<K extends Resource["kind"]> = Extract<Resource, { kind: K }>;
type Folder = Of<"folder">;
type MoveResult = {
  id: string;
  name: string;
  status: "success" | "info" | "error";
  message: string;
};
type Submission = { environment: string; destination: string; isHeld: boolean };
type Submissions = Readonly<Record<string, Submission>>;
type Step = (current: Resource[]) => { next: Resource[] } | { error: string };
type MovedFolder = {
  id: string;
  name: string;
  sourceEnv: string;
  destinationEnvironment: string;
};

export type FolderMove = {
  environment: string;
  destinationEnvironment: string;
  from: string;
  to: string;
};

const SELF_MOVE_REASON = "Folders can't be moved into themselves or their subfolders";
const RESULT_ICONS = { success: "check-c", info: "info", error: "alert-c" } as const;

const folderNameRegex = /^[a-zA-Z0-9-_]+$/;
const stripLeadingSlashes = (path: string) => path.replace(/^\/+/, "");
const normalizeFolderPathInput = (path: string) => stripLeadingSlashes(path).replace(/\s+/g, "-");
const getPathSegments = (path: string) => stripLeadingSlashes(path.trim()).split("/");
const getAbsolutePath = (path: string) => {
  const pathWithoutRoot = stripLeadingSlashes(path.trim());
  return pathWithoutRoot ? `/${pathWithoutRoot}` : "/";
};
const isValidFolderPath = (path: string) =>
  getPathSegments(path).every(
    (segment) => segment.length > 0 && segment.length <= 255 && folderNameRegex.test(segment)
  );
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

const formatFolderMoveBlock = (blockingType?: FolderMoveBlockingType, blockingPath?: string) => {
  if (!blockingType)
    return "This folder contains a resource you don't have permission to view, so it can't be moved.";
  const at = blockingPath ? ` at "${blockingPath}"` : "";
  switch (blockingType) {
    case "secret_rotation":
      return `A secret rotation exists${at}. Delete the rotation to move this folder.`;
    case "dynamic_secret":
      return `A dynamic secret exists${at}. Delete the dynamic secret to move this folder.`;
    case "honey_token":
      return `A honey token exists${at}. Delete the honey token to move this folder.`;
    case "secret_import":
      return `A secret import exists${at}. Remove the import to move this folder.`;
    case "secret_approval_policy":
    default:
      return `A secret approval policy applies${at}. Remove or change the policy to move this folder.`;
  }
};

const formatBlockedDestination = (
  blocked: FolderMoveBlockedDestination,
  environmentLabel: (slug: string) => string
) => {
  const environment = environmentLabel(blocked.destinationEnvironment);
  if (blocked.policyName && blocked.blockingPath)
    return `In ${environment}, "${blocked.blockingPath}" is governed by the secret approval policy "${blocked.policyName}", so "${blocked.folderName}" can't be moved there.`;
  return `You don't have permission to create folders in ${environment}, so "${blocked.folderName}" can't be moved there.`;
};

const destinationBlockTitle = (blockedDestinations: FolderMoveBlockedDestination[]) => {
  const hasPolicyBlock = blockedDestinations.some((blocked) => Boolean(blocked.policyName));
  const hasPermissionBlock = blockedDestinations.some((blocked) => !blocked.policyName);
  if (hasPolicyBlock && !hasPermissionBlock)
    return "The destination is protected by a secret approval policy";
  if (hasPermissionBlock && !hasPolicyBlock)
    return "You don't have permission to move to the destination";
  return "This move is blocked";
};

const useSecretSyncMoveWarning = (projectId: string, moves: TItemMove[]) => {
  const { permission } = useProjectPermission(projectId);
  const canReadSecretSyncs = permission.can(
    ProjectPermissionSecretSyncActions.Read,
    ProjectPermissionSub.SecretSyncs
  );
  const query = useV4Adapter("secrets").useSecretSyncsCoveringMove(projectId, moves, {
    enabled: canReadSecretSyncs && moves.length > 0
  });
  const secretSyncs = canReadSecretSyncs ? (query.data ?? []) : [];
  const hasError = canReadSecretSyncs && Boolean(query.error);
  const needsAcknowledgement = hasError || secretSyncs.length > 0;
  const warningKey = JSON.stringify({ moves, syncIds: secretSyncs.map(({ id }) => id), hasError });
  const [acknowledgedKey, setAcknowledgedKey] = useState<string | null>(null);
  const isAcknowledged = acknowledgedKey === warningKey;
  let blockingReason: string | undefined;
  if (query.isLoading) blockingReason = "Checking which secret syncs cover the destination";
  else if (needsAcknowledgement && !isAcknowledged)
    blockingReason = "Confirm you understand these items will be synced";
  return {
    secretSyncs,
    hasError,
    isChecking: query.isLoading,
    needsAcknowledgement,
    isAcknowledged,
    setIsAcknowledged: (value: boolean) => setAcknowledgedKey(value ? warningKey : null),
    blockingReason
  };
};

function SecretSyncMoveWarning({
  warning,
  projectId,
  noun
}: {
  warning: ReturnType<typeof useSecretSyncMoveWarning>;
  projectId: string;
  noun: string;
}) {
  const go = useGo();
  const { organization } = useV4Session();
  const { secretSyncs, hasError, isChecking, needsAcknowledgement } = warning;
  if (isChecking || !needsAcknowledgement) return null;
  const count = secretSyncs.length;
  const title = hasError
    ? "Couldn't check the destination for secret syncs"
    : `${noun.charAt(0).toUpperCase()}${noun.slice(1)} moved here will be synced to ${plural(count, "external destination")}`;
  return (
    <Alert tone="warn" title={title}>
      <div className={styles.stackTight}>
        {hasError && <span>Secret syncs may send these {noun} to external destinations.</span>}
        {count > 0 && (
          <ul className={styles.bullets}>
            {secretSyncs.map((sync) => (
              <li key={sync.id}>
                {`${sync.name} (${SECRET_SYNC_MAP[sync.destination].name}) syncs ${sync.folder?.path ?? "/"}${
                  sync.includeAllSubFolders ? " and all its subfolders." : "."
                }${sync.isAutoSyncEnabled ? "" : " Auto-sync is off, so it sends them on its next manual sync."} `}
                <Link
                  {...go.link(syncHref(organization.id, projectId, sync))}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  View sync
                </Link>
              </li>
            ))}
          </ul>
        )}
        <Checkbox
          checked={warning.isAcknowledged}
          onCheckedChange={(checked) => warning.setIsAcknowledged(checked === true)}
          label={`I understand these ${noun} ${hasError ? "may" : "will"} be synced to external destinations`}
        />
      </div>
    </Alert>
  );
}

function MoveLocationLayout({
  sourceEnvironment,
  sourcePath,
  destinationEnvironment,
  destinationPath
}: {
  sourceEnvironment: string;
  sourcePath: string;
  destinationEnvironment: ReactNode;
  destinationPath: ReactNode;
}) {
  return (
    <div className={styles.location}>
      <div className={styles.locationRow} role="group" aria-label="Source location">
        <Input readOnly aria-label="Source environment" value={sourceEnvironment} />
        <Input readOnly mono icon="folder" aria-label="Source folder" value={sourcePath} />
      </div>
      <div className={styles.moveTo} aria-hidden>
        <span className={styles.rule} />
        <span className={styles.moveToLabel}>Move to</span>
        <span className={styles.rule} />
      </div>
      <div className={styles.locationRow} role="group" aria-label="Destination location">
        {destinationEnvironment}
        {destinationPath}
      </div>
    </div>
  );
}

type Props = OverlayHostProps & {
  targets?: Resource[];
  onCompleted?: () => void;
  open?: boolean;
  onFoldersMoved?: (moves: FolderMove[]) => void;
};

function MoveSecretsDialogContent({
  open,
  targets,
  scope,
  resources,
  onClose,
  onApply,
  onToast,
  onCompleted,
  onFoldersMoved,
  submissions,
  isCheckingSubmissions,
  onSubmissionsChange
}: Props & {
  targets: Resource[];
  open: boolean;
  submissions: Submissions;
  isCheckingSubmissions: boolean;
  onSubmissionsChange: (submissions: Submissions) => void;
}) {
  const { environments, project } = scope;
  const sourcePath = targets[0]?.path ?? scope.path;
  const isSingleEnvMode = scope.visibleEnvironments.length === 1;
  const sourceEnv = scope.visibleEnvironments[0];
  const [destinationEnv, setDestinationEnv] = useState(sourceEnv.value);
  const [selectedPath, setSelectedPath] = useState("/");
  const blockFor = useManagedBlock(project);
  const [shouldOverwrite, setShouldOverwrite] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const [results, setResults] = useState<MoveResult[]>();
  const [pending, setPending] = useState(false);
  const isUnsubmitted = ({ id }: { id: string }) => !submissions[id];
  const adapter = useV4Adapter("secrets");
  const moveSecretRotation = adapter.useMoveSecretRotation();

  const group = <K extends "secret" | "folder" | "rotation">(kind: K) => {
    const byName = new Map<string, Map<string, Of<K>>>();
    targets.forEach((resource) => {
      if (resource.kind !== kind) return;
      const perEnv = byName.get(resource.name) ?? new Map<string, Of<K>>();
      perEnv.set(resource.environment, resource as Of<K>);
      byName.set(resource.name, perEnv);
    });
    return byName;
  };
  const secrets = group("secret");
  const rotations = group("rotation");
  const folders = group("folder");

  const secretMoveBlock =
    secrets.size > 0 || folders.size > 0
      ? (blockFor(
          ProjectPermissionSub.Secrets,
          ProjectPermissionSecretActions.Delete,
          { environment: sourceEnv.value, secretPath: sourcePath },
          "move secrets out of this folder"
        ) ??
        blockFor(
          ProjectPermissionSub.Secrets,
          ProjectPermissionSecretActions.Create,
          { environment: destinationEnv, secretPath: selectedPath },
          "create secrets in this destination"
        ))
      : undefined;
  const rotationMoveBlock = targets
    .filter(
      (resource): resource is Of<"rotation"> =>
        resource.kind === "rotation" &&
        (!isSingleEnvMode || resource.environment === sourceEnv.value)
    )
    .map((rotation) => {
      const connection = rotation.connectionId ? { connectionId: rotation.connectionId } : {};
      return (
        blockFor(
          ProjectPermissionSub.SecretRotation,
          ProjectPermissionSecretRotationActions.Delete,
          { ...connection, environment: rotation.environment, secretPath: sourcePath },
          "move secret rotations out of this folder"
        ) ??
        blockFor(
          ProjectPermissionSub.SecretRotation,
          ProjectPermissionSecretRotationActions.Create,
          {
            ...connection,
            environment: isSingleEnvMode ? destinationEnv : rotation.environment,
            secretPath: selectedPath
          },
          "create secret rotations in this destination"
        )
      );
    })
    .find(Boolean);
  const moveBlock = secretMoveBlock ?? rotationMoveBlock;

  const hasFolders = folders.size > 0;
  const hasSecretsOrRotations = secrets.size > 0 || rotations.size > 0;
  let title = "Move secrets";
  let noun = "secrets";
  if (hasFolders && !hasSecretsOrRotations) {
    title = "Move folders";
    noun = "folders";
  } else if (hasFolders) {
    title = "Move items";
    noun = "items";
  }

  const folderIds = [...folders.values()]
    .flatMap((perEnv) => [...perEnv.values()])
    .filter(isUnsubmitted)
    .map((folder) => folder.id);
  const eligibility = adapter.useFoldersMoveEligibility(folderIds, open);
  const isCheckingFolders = folderIds.length > 0 && eligibility.isChecking;
  const isFolderMoveBlocked =
    folderIds.length > 0 && !eligibility.isChecking && !eligibility.canMove;
  const { foldersWithRbacPolicies } = eligibility;

  const inEnvironment = <R extends Resource>(perName: Map<string, Map<string, R>>, env: string) =>
    [...perName.values()].flatMap((perEnv) => {
      const resource = perEnv.get(env);
      return resource ? [resource] : [];
    });
  const movableSecretsIn = (env: string) =>
    inEnvironment(secrets, env).filter((secret) => !secret.managedBy && !secret.honeyToken);

  const movedFolders: MovedFolder[] = (
    isSingleEnvMode
      ? inEnvironment(folders, sourceEnv.value).map(({ id, name }) => ({
          id,
          name,
          sourceEnv: sourceEnv.value,
          destinationEnvironment: destinationEnv
        }))
      : [...folders.entries()].flatMap(([name, perEnv]) =>
          [...perEnv.entries()].map(([env, { id }]) => ({
            id,
            name,
            sourceEnv: env,
            destinationEnvironment: env
          }))
        )
  ).filter(isUnsubmitted);
  const isCandidateBlocked = (candidate: string) =>
    movedFolders.some(
      ({ name, sourceEnv: env, destinationEnvironment }) =>
        env === destinationEnvironment && isPathInsideFolder(candidate, childPath(sourcePath, name))
    );

  const pathEnvironments = isSingleEnvMode
    ? environments.filter(({ value }) => value === destinationEnv)
    : environments;
  const creationEnvironments: EnvironmentOption[] = isSingleEnvMode
    ? pathEnvironments
    : environments.filter(
        ({ value }) =>
          inEnvironment(secrets, value).length > 0 ||
          inEnvironment(rotations, value).length > 0 ||
          inEnvironment(folders, value).length > 0
      );
  const pathSets = new Map(
    pathEnvironments.map(({ value }) => [
      value,
      new Set(
        resources
          .filter(
            (resource) =>
              resource.kind === "folder" &&
              resource.project === project &&
              resource.environment === value
          )
          .map((resource) => childPath(resource.path, resource.name))
      )
    ])
  );
  const options = [
    "/",
    ...[...new Set([...pathSets.values()].flatMap((paths) => [...paths]))]
      .filter((path) =>
        creationEnvironments.every(({ value }) => pathSets.get(value)?.has(path) ?? false)
      )
      .sort((left, right) => left.localeCompare(right))
  ].map((path) => {
    const disabled = isCandidateBlocked(path);
    return {
      value: path,
      label: path,
      disabled,
      description: disabled ? SELF_MOVE_REASON : undefined
    };
  });

  const destinationSelected =
    Boolean(selectedPath) &&
    (sourcePath !== selectedPath || (isSingleEnvMode && destinationEnv !== sourceEnv.value));
  const isSelfMove = destinationSelected && isCandidateBlocked(selectedPath);
  const destinationPath = destinationSelected && !isSelfMove ? selectedPath : undefined;
  const destinationCheck = adapter.useFoldersMoveDestinationEligibility(
    destinationPath
      ? movedFolders.map(({ id, name, destinationEnvironment }) => ({
          folderId: id,
          folderName: name,
          destinationEnvironment,
          destinationPath
        }))
      : []
  );
  const hasSecretsIn = (env: string) =>
    [...inEnvironment(secrets, env), ...inEnvironment(rotations, env)].some(isUnsubmitted);
  const secretEnvironments = isSingleEnvMode
    ? [{ sourceEnv: sourceEnv.value, destinationEnvironment: destinationEnv }].filter(() =>
        hasSecretsIn(sourceEnv.value)
      )
    : environments
        .filter(({ value }) => hasSecretsIn(value))
        .map(({ value }) => ({ sourceEnv: value, destinationEnvironment: value }));
  const itemMoves: TItemMove[] = destinationPath
    ? [
        ...secretEnvironments.map((move) => ({
          source: { environment: move.sourceEnv, secretPath: sourcePath },
          destination: { environment: move.destinationEnvironment, secretPath: destinationPath }
        })),
        ...movedFolders.map((folder) => ({
          source: { environment: folder.sourceEnv, secretPath: childPath(sourcePath, folder.name) },
          destination: {
            environment: folder.destinationEnvironment,
            secretPath: childPath(destinationPath, folder.name)
          }
        }))
      ]
    : [];
  const syncWarning = useSecretSyncMoveWarning(project, itemMoves);
  const environmentLabel = (slug: string) =>
    environments.find((entry) => entry.value === slug)?.label ?? slug;

  const createPath = async (query: string) => {
    const inputPath = normalizeFolderPathInput(query);
    const candidatePath = getAbsolutePath(inputPath);
    const segments = getPathSegments(inputPath);
    const missing = creationEnvironments
      .map((environment) => ({
        environment,
        paths: segments
          .map((_, index) => `/${segments.slice(0, index + 1).join("/")}`)
          .filter((path) => !pathSets.get(environment.value)?.has(path))
      }))
      .filter(({ paths }) => paths.length > 0);
    let reason: string | undefined;
    if (creationEnvironments.length === 0)
      reason = "No selected environments can create this folder";
    else if (!inputPath.trim()) reason = "Type a new folder name";
    else if (!isValidFolderPath(inputPath))
      reason = "Folder names can only contain letters, numbers, dashes, and underscores";
    else if (isCandidateBlocked(candidatePath)) reason = SELF_MOVE_REASON;
    else if (missing.length === 0) reason = "This folder already exists";
    if (reason) {
      setCreateError(reason);
      return;
    }
    const now = new Date().toISOString();
    const created: Folder[] = missing.flatMap(({ environment, paths }) =>
      paths.map((segmentPath) => {
        const parts = segmentPath.split("/").filter(Boolean);
        const path = `/${parts.slice(0, -1).join("/")}`;
        const name = parts.at(-1) ?? "";
        return {
          kind: "folder",
          project,
          environment: environment.value,
          path,
          name,
          description: "",
          id: `${project}:${environment.value}:${path}:folder:${name}`,
          createdAt: now,
          updatedAt: now
        };
      })
    );
    setPending(true);
    const isCreated = await onApply((current) => [...current, ...created], {
      title: `Created ${candidatePath} in ${missing
        .map(({ environment }) => environment.label)
        .join(", ")}`
    });
    setPending(false);
    if (!isCreated) return;
    setCreateError(undefined);
    setSelectedPath(candidatePath);
  };

  const at = (resource: Resource, env: string, path: string) =>
    resource.project === project && resource.environment === env && resource.path === path;

  const moveSecretsStep =
    (env: string, destination: string, names: string[]): Step =>
    (current) =>
      planSecretMove(current, {
        project,
        sourceEnvironment: env,
        sourcePath,
        destinationEnvironment: destination,
        destinationPath: selectedPath,
        names,
        shouldOverwrite
      });

  const moveFolderStep =
    (folder: Folder, destination: string): Step =>
    (current) => {
      if (
        current.some(
          (resource) =>
            resource.kind === "folder" &&
            at(resource, destination, selectedPath) &&
            resource.name === folder.name
        )
      )
        return {
          error: `A folder named '${folder.name}' already exists at path '${selectedPath}' in environment '${destination}'`
        };
      return {
        next: moveFolderResources(
          current,
          folder,
          [{ environment: folder.environment, destinationEnvironment: destination }],
          selectedPath
        )
      };
    };

  let working = [...resources];
  const run = (step: Step) => {
    const outcome = step(working);
    if ("next" in outcome) working = outcome.next;
    return outcome;
  };
  const attempt: Record<string, Submission> = { ...submissions };
  const isLeft = ({ id }: { id: string }) => !attempt[id];
  const submitted = (items: Resource[], isHeld: boolean) =>
    items.forEach(({ id, environment }) => {
      attempt[id] = {
        environment,
        destination:
          isSingleEnvMode && destinationEnv !== environment
            ? `${selectedPath} in ${environmentLabel(destinationEnv)}`
            : selectedPath,
        isHeld
      };
    });
  const apply = (steps: Step[], feedback: ApplyFeedback, failureTitle: string) =>
    onApply(
      (current) =>
        steps.reduce((state, step) => {
          const outcome = step(state);
          return "next" in outcome ? outcome.next : state;
        }, current),
      feedback,
      { shouldOverwrite, failureTitle, onMoved: submitted }
    );
  const waitingForReview = (removed: string[]): FlowFeedback => ({
    tone: "neutral",
    title: "Move waiting for review",
    description: removed.length
      ? `Already removed from ${sourcePath} in ${new Intl.ListFormat("en").format(
          removed.map((env) => environments.find((entry) => entry.value === env)?.label ?? env)
        )}`
      : undefined
  });
  const folderMove = (folder: Folder, destination: string): FolderMove => ({
    environment: folder.environment,
    destinationEnvironment: destination,
    from: childPath(sourcePath, folder.name),
    to: childPath(selectedPath, folder.name)
  });

  const moveRotation = (rotation: Of<"rotation">, destination: string) =>
    moveSecretRotation.mutateAsync({
      type: rotation.type as SecretRotation,
      rotationId: rotation.id,
      destinationEnvironment: destination,
      destinationSecretPath: selectedPath,
      overwriteDestination: shouldOverwrite,
      projectId: project,
      secretPath: sourcePath
    });

  const submitSingle = async () => {
    const env = sourceEnv.value;
    const secretsToMove = movableSecretsIn(env).filter(isUnsubmitted);
    const rotationsToMove = inEnvironment(rotations, env).filter(isUnsubmitted);
    const foldersToMove = inEnvironment(folders, env).filter(isUnsubmitted);
    if (!secretsToMove.length && !rotationsToMove.length && !foldersToMove.length) {
      onToast("neutral", { title: "Nothing selected to move in this environment" });
      return;
    }
    if (secretsToMove.length) {
      const step = moveSecretsStep(
        env,
        destinationEnv,
        secretsToMove.map(({ name }) => name)
      );
      const outcome = run(step);
      if ("error" in outcome) {
        onToast("bad", {
          title:
            foldersToMove.length || rotationsToMove.length
              ? `Failed to move selected secrets: ${outcome.error}`
              : outcome.error
        });
      } else {
        const saved = await apply(
          [step],
          (held) =>
            held(destinationEnv, selectedPath)
              ? waitingForReview(held(env, sourcePath) ? [] : [env])
              : { title: "Successfully moved selected secrets" },
          "Couldn't move secrets"
        );
        if (saved) submitted(secretsToMove.filter(isLeft), false);
      }
    }
    const movedRotations = await rotationsToMove.reduce<Promise<number>>(
      (chain, rotation) =>
        chain.then((count) =>
          moveRotation(rotation, destinationEnv).then(
            () => {
              submitted([rotation], false);
              return count + 1;
            },
            (error: unknown) => {
              if (!wasErrorReported(error)) failed(`Couldn't move ${rotation.name}`, error);
              return count;
            }
          )
        ),
      Promise.resolve(0)
    );
    if (movedRotations)
      onToast("ok", {
        title: `Successfully moved ${plural(movedRotations, "secret rotation")}`
      });
    const folderSteps: Step[] = [];
    const submittedFolders: Folder[] = [];
    const folderFailures: { name: string; message: string }[] = [];
    foldersToMove.forEach((folder) => {
      const step = moveFolderStep(folder, destinationEnv);
      const outcome = run(step);
      if ("error" in outcome) {
        folderFailures.push({ name: folder.name, message: outcome.error });
        return;
      }
      folderSteps.push(step);
      submittedFolders.push(folder);
    });
    if (folderSteps.length) {
      const saved = await apply(
        folderSteps,
        { title: `Successfully moved ${plural(folderSteps.length, "folder")}` },
        "Couldn't move folders"
      );
      if (saved) {
        submitted(submittedFolders.filter(isLeft), false);
        onFoldersMoved?.(submittedFolders.map((folder) => folderMove(folder, destinationEnv)));
      }
    }
    if (folderFailures.length)
      onToast("bad", {
        title: `Failed to move ${plural(folderFailures.length, "folder")}: ${folderFailures
          .map(({ name }) => name)
          .join(", ")}`,
        description: folderFailures.map(({ message }) => message).join(" ")
      });
    if ([...secretsToMove, ...rotationsToMove, ...foldersToMove].some(isLeft)) return;
    onClose();
    onCompleted?.();
  };

  const submitMulti = async () => {
    const nextResults: (MoveResult | (() => Promise<MoveResult>))[] = [];
    const steps: Step[] = [];
    const moved: FolderMove[] = [];
    const changed = new Set<string>();
    const nonSecretMoves = new Set<string>();
    const selectedCount = secrets.size + rotations.size + folders.size;
    let selectedPluralNoun = noun;
    let selectedNoun = noun === "items" ? "item" : noun.slice(0, -1);
    if (rotations.size === selectedCount) {
      selectedNoun = "secret rotation";
      selectedPluralNoun = "secret rotations";
    }
    const outcomeOf = (id: string, name: string, item: Resource, label: string): MoveResult => {
      const { destination, isHeld } = attempt[item.id] ?? { destination: selectedPath };
      return isHeld
        ? {
            id,
            name,
            status: "info",
            message: `${label} waiting for review to move to ${destination}.`
          }
        : { id, name, status: "success", message: `${label} moved to ${destination}.` };
    };
    const record = (
      env: string,
      step: Step,
      id: string,
      name: string,
      item: Resource,
      label: string
    ) => {
      if (!isUnsubmitted(item)) {
        nextResults.push(outcomeOf(id, name, item, label));
        return false;
      }
      const outcome = run(step);
      if ("error" in outcome) {
        nextResults.push({ id, name, status: "error", message: outcome.error });
        return false;
      }
      steps.push(step);
      changed.add(env);
      nextResults.push(async () => outcomeOf(id, name, item, label));
      return true;
    };
    environments.forEach((environment) => {
      const env = environment.value;
      const secretsToMove = movableSecretsIn(env);
      const rotationsToMove = inEnvironment(rotations, env);
      const foldersToMove = inEnvironment(folders, env);
      if (!secretsToMove.length && !rotationsToMove.length && !foldersToMove.length) {
        nextResults.push({
          id: env,
          name: environment.label,
          status: "info",
          message:
            selectedCount === 1
              ? `The selected ${selectedNoun} isn't in this environment.`
              : `None of the selected ${selectedPluralNoun} are in this environment.`
        });
        return;
      }
      if (secretsToMove.length) {
        const step = moveSecretsStep(
          env,
          env,
          secretsToMove.map(({ name }) => name)
        );
        record(
          env,
          step,
          env,
          environment.label,
          secretsToMove[0],
          plural(secretsToMove.length, "secret")
        );
      }
      rotationsToMove.forEach((rotation) => {
        const id = `${env}-${rotation.id}`;
        const name = `${environment.label} / ${rotation.name}`;
        nextResults.push(() =>
          moveRotation(rotation, env).then(
            (): MoveResult => {
              submitted([rotation], false);
              return outcomeOf(id, name, rotation, "Secret rotation");
            },
            (error: unknown): MoveResult => ({
              id,
              name,
              status: "error",
              message: errorMessage(error) ?? "Failed to move the secret rotation."
            })
          )
        );
      });
      foldersToMove.forEach((folder) => {
        const step = moveFolderStep(folder, env);
        if (
          record(
            env,
            step,
            `${env}-folder-${folder.name}`,
            `${environment.label} / ${folder.name}`,
            folder,
            "Folder"
          )
        ) {
          moved.push(folderMove(folder, env));
          nonSecretMoves.add(env);
        }
      });
    });
    if (steps.length) {
      const saved = await apply(
        steps,
        (held) => {
          const written = [...changed].filter(
            (env) => nonSecretMoves.has(env) || !held(env, selectedPath)
          );
          if (!written.length)
            return waitingForReview([...changed].filter((env) => !held(env, sourcePath)));
          return { title: `Moved selected ${noun} in ${plural(written.length, "environment")}` };
        },
        `Couldn't move ${noun}`
      );
      if (!saved) return;
      if (moved.length) onFoldersMoved?.(moved);
    }
    const settled = await nextResults.reduce<Promise<MoveResult[]>>(
      (chain, entry) =>
        chain.then((done) =>
          typeof entry === "function"
            ? entry().then((result) => [...done, result])
            : [...done, entry]
        ),
      Promise.resolve([])
    );
    setResults(settled);
  };

  const submit = async () => {
    if (pending) return;
    setPending(true);
    try {
      await (isSingleEnvMode ? submitSingle() : submitMulti());
    } finally {
      onSubmissionsChange(attempt);
      setPending(false);
    }
  };

  const close = () => {
    onClose();
    if (results) onCompleted?.();
  };

  const renderBody = () => {
    if (results)
      return (
        <ul className={styles.results}>
          {results.map(({ id, name, status, message }) => (
            <li key={id} className={styles.result} data-status={status}>
              <Icon name={RESULT_ICONS[status]} className={styles.resultIcon} />
              <div className={styles.resultText}>
                <span className={styles.resultName}>{name}</span>
                <SmallText muted>{message}</SmallText>
              </div>
            </li>
          ))}
        </ul>
      );
    if (isCheckingFolders) return <Spinner label="Checking whether this folder can be moved" />;
    if (isFolderMoveBlocked)
      return (
        <Alert tone="bad" title="This folder can't be moved">
          {eligibility.blockedFolders.length ? (
            <ul className={styles.bullets}>
              {eligibility.blockedFolders.map(({ folderName, blockingType, blockingPath }) => (
                <li key={folderName}>{formatFolderMoveBlock(blockingType, blockingPath)}</li>
              ))}
            </ul>
          ) : (
            "Couldn't check whether this folder can be moved. Close this dialog and try again."
          )}
        </Alert>
      );
    const isSingleRbacFolder = foldersWithRbacPolicies.length === 1;
    const submittedGroups = Object.values(
      groupBy(
        targets.filter(({ id }) => submissions[id]),
        ({ id }) => JSON.stringify(submissions[id])
      )
    );
    return (
      <div className={styles.stack}>
        {submittedGroups.length > 0 && (
          <Alert title="Only the remaining items will move">
            <ul className={styles.bullets}>
              {submittedGroups.map((items) => {
                const { environment, destination, isHeld } = submissions[items[0].id];
                const label = items.length === 1 ? items[0].name : plural(items.length, "item");
                return (
                  <li key={items[0].id}>
                    {`${environmentLabel(environment)}: ${label} ${
                      isHeld ? "waiting for review to move to" : "moved to"
                    } ${destination}`}
                  </li>
                );
              })}
            </ul>
          </Alert>
        )}
        <div className={styles.stackTight}>
          <MoveLocationLayout
            sourceEnvironment={
              isSingleEnvMode ? sourceEnv.label : `${environments.length} environments`
            }
            sourcePath={sourcePath}
            destinationEnvironment={
              isSingleEnvMode ? (
                <Combobox
                  label="Destination environment"
                  placeholder="Environment..."
                  value={destinationEnv}
                  options={environments}
                  onChange={(value) => {
                    setDestinationEnv(value);
                    setSelectedPath("/");
                    setCreateError(undefined);
                  }}
                />
              ) : (
                <Input readOnly aria-label="Destination environments" value="Same environments" />
              )
            }
            destinationPath={
              <div className={styles.stackTight}>
                <Combobox
                  label="Destination folder"
                  mono
                  options={options}
                  value={selectedPath}
                  placeholder="Select a destination folder..."
                  emptyText="No folders found. Type a path to create one."
                  invalid={Boolean(createError)}
                  onValueChange={(value) => {
                    setSelectedPath(value);
                    setCreateError(undefined);
                  }}
                  onCreate={createPath}
                />
                <FieldError>{createError}</FieldError>
              </div>
            }
          />
          {!isSingleEnvMode && <SmallText muted>Creates one commit per environment.</SmallText>}
        </div>
        {isSelfMove && (
          <Alert tone="bad" title="This move is not allowed">
            You cannot move a folder into itself or one of its own subfolders.
          </Alert>
        )}
        {!isSelfMove &&
          destinationCheck.isDestinationBlocked &&
          (destinationCheck.blockedDestinations.length ? (
            <Alert tone="bad" title={destinationBlockTitle(destinationCheck.blockedDestinations)}>
              <ul className={styles.bullets}>
                {destinationCheck.blockedDestinations.map((blocked) => (
                  <li key={`${blocked.folderName}:${blocked.destinationEnvironment}`}>
                    {formatBlockedDestination(blocked, environmentLabel)}
                  </li>
                ))}
              </ul>
            </Alert>
          ) : (
            <Alert tone="bad" title="Couldn't verify the destination">
              We couldn&apos;t check whether the destination allows this move. Try again.
            </Alert>
          ))}
        {foldersWithRbacPolicies.length > 0 && (
          <Alert
            tone="warn"
            title={`Folder permissions will move with ${isSingleRbacFolder ? "this folder" : "these folders"}`}
          >
            {`Users and identities with access granted on ${foldersWithRbacPolicies
              .map((name) => `"${name}"`)
              .join(", ")} or ${
              isSingleRbacFolder ? "its subfolders" : "their subfolders"
            } keep it at the new location.`}
          </Alert>
        )}
        <SecretSyncMoveWarning warning={syncWarning} projectId={project} noun={noun} />
      </div>
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogContent
        className={styles.moveDialog}
        pending={pending}
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{results ? "Move summary" : title}</DialogTitle>
          {!isSingleEnvMode && !results && (
            <DialogDescription>Moves to the same folder in each environment.</DialogDescription>
          )}
        </DialogHeader>
        {renderBody()}
        <DialogFooter>
          {results || isCheckingFolders || isFolderMoveBlocked ? (
            <Button variant="outline" onClick={close}>
              Close
            </Button>
          ) : (
            <>
              {hasSecretsOrRotations && (
                <span className={styles.overwrite}>
                  <Switch
                    disabled={pending}
                    checked={shouldOverwrite}
                    onCheckedChange={setShouldOverwrite}
                    label="Overwrite existing secrets"
                  />
                  <Tooltip content="Overwrite matching destination keys, including keys hidden by your access.">
                    <span className={styles.hint}>
                      <Icon
                        name="info"
                        size="var(--cipher-size-icon-small)"
                        label="About overwriting existing secrets"
                      />
                    </span>
                  </Tooltip>
                </span>
              )}
              <DialogClose asChild>
                <Button variant="ghost">Cancel</Button>
              </DialogClose>
              <Button
                loading={pending}
                disabledReason={
                  moveBlock ??
                  (destinationSelected ? undefined : "Choose a destination first") ??
                  (isSelfMove ? SELF_MOVE_REASON : undefined) ??
                  (destinationCheck.isChecking ? "Checking the destination" : undefined) ??
                  (destinationCheck.isDestinationBlocked
                    ? "The destination blocks this move"
                    : undefined) ??
                  syncWarning.blockingReason ??
                  (isCheckingSubmissions ? "Checking open change requests" : undefined)
                }
                onClick={submit}
              >
                {title}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function MoveSecretsDialog(props: Props) {
  const { targets, open } = props;
  const [last, setLast] = useState(targets);
  const [session, setSession] = useState(0);
  const [submissions, setSubmissions] = useState<Submissions>({});
  const [isCheckingSubmissions, setIsCheckingSubmissions] = useState(false);
  const fetchApprovalRequests = useV4Adapter("secrets").useFetchApprovalRequests();
  const projectId = props.scope.project;
  const openRequests = useQuery({
    queryKey: ["open-requests-for-held-moves", projectId, session],
    queryFn: () => fetchApprovalRequests({ projectId, status: "open", limit: 100 }),
    enabled: isCheckingSubmissions,
    staleTime: 0,
    gcTime: 0
  });
  if (isCheckingSubmissions && openRequests.isFetchedAfterMount && !openRequests.isFetching) {
    setIsCheckingSubmissions(false);
    const { approvals = [], totalCount = 0 } = openRequests.data ?? {};
    if (openRequests.isSuccess && totalCount <= approvals.length) {
      const requestedIds = new Set(
        approvals.flatMap(({ commits }) => commits.map(({ secretId }) => secretId))
      );
      setSubmissions(
        Object.fromEntries(Object.entries(submissions).filter(([id]) => requestedIds.has(id)))
      );
    }
  }
  if (targets && targets !== last) {
    const held = Object.fromEntries(
      Object.entries(submissions).filter(
        ([id, { isHeld }]) => isHeld && last?.some((item) => item.id === id)
      )
    );
    const isResuming =
      targets.every(({ id }) => last?.some((item) => item.id === id)) &&
      targets.some(({ id }) => !held[id]);
    setSubmissions(isResuming ? held : {});
    setIsCheckingSubmissions(isResuming && Object.keys(held).length > 0);
    setLast(targets);
    setSession(session + 1);
  }
  if (!last) return null;
  return (
    <MoveSecretsDialogContent
      key={session}
      {...props}
      submissions={submissions}
      isCheckingSubmissions={isCheckingSubmissions}
      onSubmissionsChange={setSubmissions}
      targets={last}
      open={open ?? Boolean(targets)}
    />
  );
}
