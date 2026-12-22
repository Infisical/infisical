import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
import { Combobox } from "@infisical/cipher/ui/combobox";
import { FieldError, FieldLabel } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline } from "@infisical/cipher/ui/layout";
import { ScrollArea } from "@infisical/cipher/ui/scroll-area";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Switch } from "@infisical/cipher/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRows
} from "@infisical/cipher/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@infisical/cipher/ui/tabs";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import {
  ArrowRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CodeXmlIcon,
  EyeOffIcon,
  MessageSquareIcon,
  TagsIcon,
  WrapTextIcon
} from "lucide-react";

import { parsePastedSecrets } from "@app/components/utilities/parseSecrets";
import {
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import type { TParsedEnv } from "@app/helpers/parsedEnv";
import {
  buildFolderTree,
  flattenNestedJson,
  getNestedJsonObject,
  joinSecretPath,
  type TFolderNode
} from "@app/helpers/parseNestedJson";

import type { ScopeState } from "../../../../data/secrets/contract";
import { kindTone } from "../../../resource-kind";
import type { Resource, Secret } from "../../secrets-model";
import { environmentLabel, folderExists, secretsAt } from "../flows/shared";
import type { FlowFeedback } from "../flows/types";
import {
  countBucket,
  flowOutcome,
  type FlowSession,
  useOverviewAnalytics
} from "../overview-analytics";
import { useManagedBlock } from "../row-actions/permissions";
import type { OverlayHostProps } from "../row-actions/types";
import {
  buildInitialMatrixMap,
  mapCsvMatrix,
  MATRIX_ROWS,
  pickInnerSeparator,
  type SecretMatrixMap
} from "./csv-column-map";
import { type CsvData, parseSecretFile } from "./parse-secret-file";

import flowStyles from "../flows/flows.module.css";
import styles from "./import-secrets.module.css";

export type ParsedEnv = TParsedEnv;

export type ImportSecretsRequest = {
  step: "upload" | "paste";
  file?: File;
  parsed?: ParsedEnv;
};

type Props = OverlayHostProps & {
  request?: ImportSecretsRequest;
  scopeState: (scope: { environment: string; path: string }) => ScopeState;
  onComplete?: (environments: string[]) => void;
};

type TReviewRow =
  | { type: "folder"; id: string; depth: number; node: TFolderNode }
  | { type: "secret"; id: string; depth: number; key: string; secretData: TParsedEnv[string] };

const MAX_BATCH_REQUEST_BYTES = 1024 * 1024;
const PASTE_SECRETS_FORM_ID = "import-paste-secrets-form";
const uploadKey = (environment: string, path: string, name: string) =>
  `${environment}\u0000${path}\u0000${name}`;
const NONE = "none";
const mask = "••••••••••••••••••••••";
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const indent = (depth?: number) =>
  depth ? { paddingInlineStart: `calc(var(--cipher-space-24) * ${depth})` } : undefined;

function MatrixRow({
  label,
  icon,
  hint,
  value,
  options,
  onChange
}: {
  label: string;
  icon: ReactNode;
  hint?: ReactNode;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <>
      <Combobox
        label={`Import column for ${label.toLowerCase()}`}
        placeholder="Select an option..."
        value={value}
        options={options}
        onChange={onChange}
      />
      <span className={styles.arrow}>
        <Icon icon={ArrowRightIcon} size="var(--cipher-size-icon-label)" />
      </span>
      <span className={styles.mapResult}>
        <Badge tone="soft" size="control-sm" className={styles.mapBadge}>
          {icon}
          {label}
        </Badge>
        {hint && (
          <Tooltip content={hint}>
            <span className={flowStyles.hint}>
              <Icon
                name="info"
                size="var(--cipher-size-icon-small)"
                label={`About ${label.toLowerCase()}`}
              />
            </span>
          </Tooltip>
        )}
      </span>
    </>
  );
}

function PasteExamples() {
  return (
    <span className={styles.examples}>
      <span>
        <span>Example formats:</span>
        <br />
        <span className={styles.examplesNote}>
          Each entry&apos;s key becomes the secret name and its value becomes the secret value.
        </span>
      </span>
      <pre className={styles.examplesBlock}>
        <span className={styles.examplesNote}>{"// .json: { <secret-name>: <secret-value> }"}</span>
        {`\n${JSON.stringify(
          {
            DATABASE_URL: "postgres://user:pass@host:5432/db",
            API_KEY: "sk_live_abc123",
            NODE_ENV: "production"
          },
          null,
          2
        )}`}
      </pre>
      <pre className={styles.examplesBlock}>
        <span className={styles.examplesNote}># .env</span>
        {'\nAPP_NAME="example-service"\nAPP_VERSION="1.2.3"\nNODE_ENV="production"'}
      </pre>
      <pre className={styles.examplesBlock}>
        <span className={styles.examplesNote}># .yml</span>
        {"\nAPP_NAME: example-service\nAPP_VERSION: 1.2.3\nNODE_ENV: production"}
      </pre>
    </span>
  );
}

function ImportSecretsContent({
  request,
  scope,
  resources,
  onApply,
  onToast,
  onClose,
  onComplete,
  scopeState,
  closed
}: Props & { request: ImportSecretsRequest; closed: boolean }) {
  const initialParsedSecrets = request.parsed;
  const overviewAnalytics = useOverviewAnalytics();
  const importSession = useRef<{ source: "paste" | "drop" | "upload"; session: FlowSession }>(
    undefined
  );
  const openImportSession = (source: "paste" | "drop" | "upload") => {
    if (importSession.current?.source === source) return;
    importSession.current?.session.cancel();
    importSession.current = {
      source,
      session: overviewAnalytics.open({ action: "import", resourceType: "mixed", source })
    };
  };
  const initialSource = (() => {
    if (request.parsed || request.step === "paste") return "paste";
    return request.file ? "drop" : "upload";
  })();
  useEffect(() => {
    if (closed) importSession.current?.session.cancel();
    else openImportSession(initialSource);
  }, [closed]);
  const [uploading, setUploading] = useState(false);
  const [completed, setCompleted] = useState(() => new Set<string>());
  const [parsedSecrets, setParsedSecrets] = useState<TParsedEnv | null>(null);
  const [importMethod, setImportMethod] = useState(request.step);
  const tabsId = useId();
  const [inputFocusVisible, setInputFocusVisible] = useState(false);
  const [pasteValue, setPasteValue] = useState("");
  const [pasteError, setPasteError] = useState<string>();
  const [isDragActive, setIsDragActive] = useState(false);
  const [csvData, setCsvData] = useState<CsvData | null>(null);
  const [matrixMap, setMatrixMap] = useState<SecretMatrixMap | null>(null);
  const [visibleSecretKeys, setVisibleSecretKeys] = useState<Set<string>>(new Set());
  const [shouldOverwrite, setShouldOverwrite] = useState(false);
  const [conflictsOpen, setConflictsOpen] = useState(false);
  const [keyOverrides, setKeyOverrides] = useState<Record<string, string>>({});
  const [nestedJson, setNestedJson] = useState<Record<string, unknown> | null>(null);
  const [shouldImportNested, setShouldImportNested] = useState(false);
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set());
  const pasteRef = useRef<HTMLTextAreaElement>(null);
  const environmentValues = scope.environments.map((environment) => environment.value);
  const [selectedEnvs, setSelectedEnvs] = useState(() =>
    scope.visibleEnvironments
      .map((environment) => environment.value)
      .filter((value) => environmentValues.includes(value))
  );

  const blockFor = useManagedBlock(scope.project);
  const uploadBlock = selectedEnvs
    .flatMap((environment) => [
      blockFor(
        ProjectPermissionSub.Secrets,
        ProjectPermissionSecretActions.Create,
        { environment, secretPath: scope.path },
        `create secrets in ${environmentLabel(environment)}`
      ),
      shouldOverwrite
        ? blockFor(
            ProjectPermissionSub.Secrets,
            ProjectPermissionSecretActions.Edit,
            { environment, secretPath: scope.path },
            `overwrite secrets in ${environmentLabel(environment)}`
          )
        : undefined
    ])
    .find(Boolean);

  const activeSecrets = initialParsedSecrets || parsedSecrets;

  const nestedImport = useMemo(
    () => (nestedJson && shouldImportNested ? flattenNestedJson(nestedJson) : null),
    [nestedJson, shouldImportNested]
  );
  const folderTree = useMemo(
    () => (nestedImport ? buildFolderTree(nestedImport) : null),
    [nestedImport]
  );

  const reviewRows = useMemo<TReviewRow[]>(() => {
    const toSecretRows = (secrets: TParsedEnv, depth: number, path?: string): TReviewRow[] =>
      Object.entries(secrets).map(([key, secretData]) => ({
        type: "secret",
        id: path ? `${path}:${key}` : key,
        depth,
        key,
        secretData
      }));
    if (!folderTree) return activeSecrets ? toSecretRows(activeSecrets, 0) : [];
    const toFolderRows = (node: TFolderNode, depth: number): TReviewRow[] => [
      { type: "folder", id: node.path, depth, node },
      ...(collapsedFolders.has(node.path)
        ? []
        : [
            ...toSecretRows(node.secrets, depth + 1, node.path),
            ...node.children.flatMap((child) => toFolderRows(child, depth + 1))
          ])
    ];
    return [
      ...toSecretRows(folderTree.secrets, 0, "/"),
      ...folderTree.children.flatMap((child) => toFolderRows(child, 0))
    ];
  }, [folderTree, activeSecrets, collapsedFolders]);

  const allSecretKeys = nestedImport
    ? Object.entries(nestedImport.secretsByPath).flatMap(([path, secrets]) =>
        Object.keys(secrets).map((key) => `${path}:${key}`)
      )
    : Object.keys(activeSecrets ?? {});
  const secretCount = allSecretKeys.length;
  const folderCount = nestedImport?.folderPaths.length ?? 0;
  const folderSummary = nestedImport ? ` across ${plural(folderCount, "folder")}` : "";
  const hasNestedErrors = Boolean(nestedImport?.errors.length);
  const areAllFoldersCollapsed = Boolean(
    nestedImport?.folderPaths.length &&
    nestedImport.folderPaths.every((path) => collapsedFolders.has(path))
  );
  const hasInvalidKey = activeSecrets
    ? Object.entries(activeSecrets).some(
        ([key, s]) => s.isFileSecret && !(keyOverrides[key] ?? key).trim()
      )
    : false;
  const isOverRequestLimit = useMemo(() => {
    if (!activeSecrets || nestedImport) return false;
    const payload = JSON.stringify({
      projectId: scope.project,
      environment: selectedEnvs.reduce(
        (longest, slug) => (slug.length > longest.length ? slug : longest),
        ""
      ),
      secretPath: scope.path,
      secrets: Object.entries(activeSecrets).map(([key, s]) => ({
        secretKey: keyOverrides[key] ?? key,
        secretValue: s.value,
        secretComment: s.comments.join("\n"),
        type: "shared",
        tagIds: s.tagSlugs?.map(() => "00000000-0000-0000-0000-000000000000"),
        secretMetadata: s.secretMetadata,
        skipMultilineEncoding: s.skipMultilineEncoding
      }))
    });
    return new TextEncoder().encode(payload).length > MAX_BATCH_REQUEST_BYTES;
  }, [activeSecrets, keyOverrides, nestedImport, scope.project, scope.path, selectedEnvs]);
  const pendingReason = uploading ? "Wait for the upload to finish" : undefined;
  let uploadReason = uploadBlock;
  if (!selectedEnvs.length) uploadReason = "Select at least one environment first";
  else if (hasNestedErrors) uploadReason = "Fix the keys that can't be imported first";
  else if (hasInvalidKey) uploadReason = "Enter a key for every file secret first";
  else if (isOverRequestLimit) uploadReason = "Split these secrets into uploads under 1 MB";

  const toastError = useCallback((title: string) => onToast("bad", { title }), [onToast]);

  const handleParsedSecrets = useCallback(
    (env: TParsedEnv, jsonSource?: string) => {
      if (!Object.keys(env).length) {
        toastError("No secrets found in the provided data.");
        return;
      }
      setParsedSecrets(env);
      setNestedJson(getNestedJsonObject(jsonSource));
    },
    [toastError]
  );

  const parseFile = useCallback(
    (file?: File) => {
      if (!file) {
        toastError(
          "You can't inject files from VS Code. Click 'Reveal in finder', and drag your file directly from the directory where it's located."
        );
        return;
      }
      const isCsv = file.name.toLowerCase().endsWith(".csv") || file.type === "text/csv";
      if (!isCsv && file.size > MAX_BATCH_REQUEST_BYTES) {
        toastError("This file exceeds the 1 MB upload limit. Split it into smaller files.");
        return;
      }
      parseSecretFile(file, {
        onParsedSecrets: handleParsedSecrets,
        onCsvData: (data) => {
          setCsvData(data);
          setMatrixMap(buildInitialMatrixMap(data.headers));
        },
        onError: toastError
      });
    },
    [handleParsedSecrets, toastError]
  );

  const handledFile = useRef<File>(undefined);
  useEffect(() => {
    if (!request.file || handledFile.current === request.file) return;
    handledFile.current = request.file;
    parseFile(request.file);
  }, [request.file, parseFile]);

  const submitPaste = () => {
    const value = pasteValue.trim();
    const env = parsePastedSecrets(value);
    if (!Object.keys(env).length) {
      setPasteError("No secrets found. Please make sure the provided format is valid.");
      pasteRef.current?.focus();
      return;
    }
    setPasteValue("");
    setPasteError(undefined);
    handleParsedSecrets(env, value);
  };

  const confirmMapping = () => {
    if (!csvData || !matrixMap) return;
    if (!csvData.matrix.length) {
      toastError("Invalid secret matrix.");
      return;
    }
    const innerSeparator = pickInnerSeparator(csvData.delimiter);
    const { env, malformedMetadataRows } = mapCsvMatrix(csvData.matrix, matrixMap, innerSeparator);
    if (malformedMetadataRows > 0)
      onToast("neutral", {
        title: `Skipped malformed metadata in ${plural(malformedMetadataRows, "row")}`,
        description: `Expected format: key=value${innerSeparator}key=value`
      });
    setCsvData(null);
    setMatrixMap(null);
    handleParsedSecrets(env);
  };

  const toggleSet = (setter: typeof setVisibleSecretKeys, key: string) =>
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const areAllVisible =
    allSecretKeys.length > 0 && allSecretKeys.every((key) => visibleSecretKeys.has(key));

  const handleBack = () => {
    setCompleted(new Set());
    setParsedSecrets(null);
    setNestedJson(null);
    setShouldImportNested(false);
    setCollapsedFolders(new Set());
    setVisibleSecretKeys(new Set());
    setKeyOverrides({});
  };

  const writes = (() => {
    if (!activeSecrets) return [];
    if (nestedImport)
      return Object.entries(nestedImport.secretsByPath).map(([path, secrets]) => ({
        rowPrefix: `${path}:`,
        path: joinSecretPath(scope.path, path),
        secrets
      }));
    return [{ rowPrefix: "", path: scope.path, secrets: activeSecrets }];
  })();
  const conflicts = selectedEnvs.flatMap((environment) =>
    writes.flatMap(({ rowPrefix, path, secrets }) => {
      const existing = new Set(
        secretsAt(resources, scope.project, environment, path).map((secret) => secret.name)
      );
      return Object.entries(secrets).flatMap(([key, data]) => {
        const name = (data.isFileSecret ? (keyOverrides[key] ?? key) : key).trim();
        return existing.has(name) && !completed.has(uploadKey(environment, path, name))
          ? [
              {
                id: `${environment}:${rowPrefix}${key}`,
                rowId: `${rowPrefix}${key}`,
                name,
                environment: environmentLabel(environment),
                location: `${environmentLabel(environment)}: ${path}`
              }
            ]
          : [];
      });
    })
  );
  const targetStates = selectedEnvs.flatMap((environment) =>
    writes
      .filter(({ path }) => folderExists(resources, scope.project, environment, path))
      .map(({ path }) => ({ environment, path, state: scopeState({ environment, path }) }))
  );
  const unloadedTarget =
    targetStates.find((target) => target.state === "failed") ??
    targetStates.find((target) => target.state === "loading");
  if (!uploadReason && unloadedTarget)
    uploadReason =
      unloadedTarget.state === "failed"
        ? `Couldn't load the existing secrets in ${environmentLabel(unloadedTarget.environment)} ${unloadedTarget.path}`
        : `Loading the existing secrets in ${environmentLabel(unloadedTarget.environment)} ${unloadedTarget.path}`;
  const conflictEnvironments = (rowId: string) =>
    conflicts.filter((conflict) => conflict.rowId === rowId).map((entry) => entry.environment);

  const handleImport = async (overwrite: boolean) => {
    if (uploading || !activeSecrets || !selectedEnvs.length) return;
    const timestamp = new Date().toISOString();
    const folderPaths = [
      ...(scope.path === "/" ? [] : [scope.path]),
      ...(nestedImport?.folderPaths.map((path) => joinSecretPath(scope.path, path)) ?? [])
    ];
    const plan = (
      current: readonly Resource[],
      held: (environment: string, path: string) => boolean = () => false
    ) => {
      const next = [...current];
      const counts = { created: 0, updated: 0, skipped: 0, folders: 0 };
      const written: { environment: string; secret: string }[] = [];
      selectedEnvs.forEach((environment) => {
        folderPaths.forEach((path) => {
          if (folderExists(next, scope.project, environment, path)) return;
          const segments = path.split("/").filter(Boolean);
          next.push({
            kind: "folder",
            id: crypto.randomUUID(),
            project: scope.project,
            environment,
            path: `/${segments.slice(0, -1).join("/")}`,
            name: segments.at(-1) ?? "",
            description: "",
            createdAt: timestamp,
            updatedAt: timestamp
          });
          counts.folders += 1;
        });
        writes.forEach(({ path, secrets }) => {
          if (held(environment, path)) return;
          const existing = new Map(
            secretsAt(next, scope.project, environment, path).map((secret) => [secret.name, secret])
          );
          Object.entries(secrets).forEach(([key, data]) => {
            const name = (data.isFileSecret ? (keyOverrides[key] ?? key) : key).trim();
            if (completed.has(uploadKey(environment, path, name))) return;
            const comment = data.comments.join("\n");
            const metadata = data.secretMetadata?.map((entry) => ({ ...entry, encrypted: false }));
            const multiline =
              data.skipMultilineEncoding === undefined
                ? {}
                : { skipMultilineEncoding: data.skipMultilineEncoding };
            const match = existing.get(name);
            if (!match) {
              const created: Secret = {
                kind: "secret",
                id: crypto.randomUUID(),
                project: scope.project,
                environment,
                path,
                name,
                value: { status: "present", value: data.value },
                comment,
                tags: data.tagSlugs ?? [],
                metadata: metadata ?? [],
                version: 1,
                createdAt: timestamp,
                updatedAt: timestamp,
                ...multiline
              };
              next.push(created);
              existing.set(name, created);
              counts.created += 1;
              written.push({ environment, secret: `${path}\u0000${name}` });
              return;
            }
            if (!overwrite) {
              counts.skipped += 1;
              return;
            }
            const version = match.version + 1;
            const updated: Secret = {
              ...match,
              value: { status: "present", value: data.value },
              version,
              updatedAt: timestamp,
              ...(comment ? { comment } : {}),
              ...(data.tagSlugs?.length ? { tags: data.tagSlugs } : {}),
              ...(metadata?.length ? { metadata } : {}),
              ...multiline
            };
            next[next.indexOf(match)] = updated;
            existing.set(name, updated);
            counts.updated += 1;
            written.push({ environment, secret: `${path}\u0000${name}` });
          });
        });
      });
      return { next, counts, written };
    };
    const { counts } = plan(resources);
    const finish = importSession.current?.session.submit({
      countBucket: countBucket(
        (Object.keys(activeSecrets).length + (nestedImport?.folderPaths.length ?? 0)) *
          selectedEnvs.length
      )
    });
    const targetOf = (environments: string[]) =>
      environments.length === 1
        ? environmentLabel(environments[0])
        : plural(environments.length, "environment");
    const target = targetOf(selectedEnvs);
    const noneUploaded = (result: typeof counts): FlowFeedback => ({
      tone: "neutral",
      title: `No secrets uploaded to ${target}`,
      description: [
        result.folders && `Created ${plural(result.folders, "folder")}.`,
        result.skipped &&
          `${result.skipped === 1 ? "1 secret already exists" : `${result.skipped} secrets already exist`}. Turn on overwrite existing secrets to update them.`
      ]
        .filter(Boolean)
        .join(" ")
    });
    if (counts.created || counts.updated || counts.folders) {
      setUploading(true);
      const applied = new Set(completed);
      let approvalOnly = false;
      const saved = await onApply(
        (current) => plan(current).next,
        (held) => {
          const result = plan(resources, held);
          const keys = new Set(result.written.map((entry) => entry.secret)).size;
          if (!keys) return noneUploaded(result.counts);
          const environments = selectedEnvs.filter((environment) =>
            result.written.some((entry) => entry.environment === environment)
          );
          return {
            title: `Uploaded ${plural(keys, "secret")}${folderSummary} to ${targetOf(environments)}`,
            description: [
              result.counts.created && `${plural(result.counts.created, "secret")} created`,
              result.counts.updated && `${result.counts.updated} updated`,
              result.counts.skipped && `${result.counts.skipped} skipped`
            ]
              .filter(Boolean)
              .join(", "),
            share: true
          };
        },
        {
          failureTitle: "Upload incomplete. Check the target environments before retrying.",
          onApplied: (outcome) => {
            ({ approvalOnly } = outcome);
          },
          onSecretApplied: ({ environment, path, name }) => {
            applied.add(uploadKey(environment, path, name));
          }
        }
      )
        .catch((error: unknown) => {
          finish?.("failed");
          throw error;
        })
        .finally(() => setUploading(false));
      finish?.(flowOutcome(saved, approvalOnly));
      if (!saved) {
        setCompleted(applied);
        return;
      }
    } else {
      finish?.("empty", { countBucket: "0" });
      onToast("neutral", noneUploaded(counts));
    }
    onClose();
    onComplete?.(selectedEnvs);
  };

  const handleUpload = () => {
    if (conflicts.length && !shouldOverwrite) {
      setConflictsOpen(true);
      return;
    }
    handleImport(shouldOverwrite);
  };

  if (csvData && matrixMap) {
    const innerSeparator = pickInnerSeparator(csvData.delimiter);
    const headerOptions = csvData.headers.map((header, col) => ({
      value: col.toString(),
      label: header
    }));
    return (
      <SheetContent className={styles.sheet}>
        <SheetHeader>
          <SheetTitle>Import column mapping</SheetTitle>
          <SheetDescription>Match each column in your file to a secret field.</SheetDescription>
        </SheetHeader>
        <SheetBody>
          <div className={styles.mapGrid}>
            <span className={flowStyles.labelRow}>
              <FieldLabel>Import column</FieldLabel>
            </span>
            <span />
            <span className={flowStyles.labelRow}>
              <FieldLabel>Resulting import</FieldLabel>
            </span>
            {MATRIX_ROWS.map((row) => (
              <MatrixRow
                key={row.mapKey}
                label={row.label}
                icon={row.icon}
                hint={row.hint?.(innerSeparator)}
                value={matrixMap[row.mapKey]?.toString() ?? NONE}
                options={
                  row.mapKey === "key"
                    ? headerOptions
                    : [{ value: NONE, label: "None" }, ...headerOptions]
                }
                onChange={(value) =>
                  setMatrixMap(
                    (current) =>
                      current && {
                        ...current,
                        [row.mapKey]: value === NONE ? null : parseInt(value, 10)
                      }
                  )
                }
              />
            ))}
          </div>
        </SheetBody>
        <SheetFooter>
          <Inline justify="between">
            <Button
              variant="outline"
              onClick={() => {
                setCsvData(null);
                setMatrixMap(null);
              }}
            >
              Back
            </Button>
            <Button onClick={confirmMapping}>Confirm mapping</Button>
          </Inline>
        </SheetFooter>
      </SheetContent>
    );
  }

  if (!activeSecrets) {
    return (
      <SheetContent className={styles.sheet}>
        <SheetHeader
          tabs={
            <Tabs
              value={importMethod}
              onValueChange={(value) => {
                setImportMethod(value as "upload" | "paste");
                openImportSession(value === "paste" ? "paste" : "upload");
              }}
            >
              <TabsList aria-label="Secret import method">
                <TabsTrigger
                  value="upload"
                  id={`${tabsId}-upload`}
                  aria-controls={`${tabsId}-upload-panel`}
                >
                  Upload file
                </TabsTrigger>
                <TabsTrigger
                  value="paste"
                  id={`${tabsId}-paste`}
                  aria-controls={PASTE_SECRETS_FORM_ID}
                >
                  Paste secrets
                </TabsTrigger>
              </TabsList>
            </Tabs>
          }
        />
        <SheetBody>
          <SheetTitle className={styles.srOnly}>Upload secrets</SheetTitle>
          <div
            id={`${tabsId}-upload-panel`}
            role="tabpanel"
            aria-labelledby={`${tabsId}-upload`}
            hidden={importMethod !== "upload"}
          >
            <div
              className={styles.dropzone}
              data-dragging={isDragActive || undefined}
              data-focus-visible={inputFocusVisible || undefined}
              onDragEnter={(event) => {
                event.preventDefault();
                setIsDragActive(true);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                setIsDragActive(true);
              }}
              onDragLeave={(event) => {
                event.preventDefault();
                setIsDragActive(false);
              }}
              onDrop={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setIsDragActive(false);
                parseFile(event.dataTransfer.files[0]);
              }}
            >
              <span className={styles.dropzoneMedia}>
                <Icon name="upload" size={20} />
              </span>
              <span className={styles.dropzoneTitle}>
                {isDragActive ? (
                  "Drop your file here"
                ) : (
                  <>
                    Drag & drop or <span className={styles.dropzoneAccent}>choose file</span> to
                    upload
                  </>
                )}
              </span>
              <span>.env, .json, .yml, .csv, .pfx, .pem, or .crt (1 MB request limit)</span>
              <input
                type="file"
                aria-label="Choose file to upload"
                className={styles.dropzoneInput}
                onFocus={(event) =>
                  setInputFocusVisible(event.currentTarget.matches(":focus-visible"))
                }
                onBlur={() => setInputFocusVisible(false)}
                accept=".txt,.env,.yml,.yaml,.json,.csv,.pfx,.pem,.crt"
                onChange={(event) => {
                  const { currentTarget } = event;
                  parseFile(currentTarget.files?.[0]);
                  currentTarget.value = "";
                }}
              />
            </div>
          </div>
          <form
            id={PASTE_SECRETS_FORM_ID}
            role="tabpanel"
            aria-labelledby={`${tabsId}-paste`}
            hidden={importMethod !== "paste"}
            className={styles.pasteForm}
            onSubmit={(event) => {
              event.preventDefault();
              submitPaste();
            }}
          >
            <span className={flowStyles.labelRow}>
              <FieldLabel htmlFor="import-paste-secrets">Secret values</FieldLabel>
              <Tooltip content={<PasteExamples />}>
                <span className={flowStyles.hint}>
                  <Icon name="info" size="var(--cipher-size-icon-small)" label="Example formats" />
                </span>
              </Tooltip>
            </span>
            <Textarea
              ref={pasteRef}
              id="import-paste-secrets"
              className={styles.pasteArea}
              value={pasteValue}
              aria-invalid={Boolean(pasteError) || undefined}
              placeholder="Paste secrets in .json, .yml or .env format..."
              spellCheck={false}
              onChange={(event) => {
                setPasteValue(event.target.value);
                setPasteError(undefined);
              }}
            />
            {pasteError && <FieldError>{pasteError}</FieldError>}
          </form>
        </SheetBody>
        <SheetFooter>
          <Inline gap={8} justify="end">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            {importMethod === "paste" && (
              <Button
                type="submit"
                form={PASTE_SECRETS_FORM_ID}
                disabledReason={pasteValue ? undefined : "Paste your secrets first"}
              >
                Parse secrets
              </Button>
            )}
          </Inline>
        </SheetFooter>
      </SheetContent>
    );
  }

  return (
    <SheetContent className={styles.sheet} pending={uploading}>
      <SheetHeader>
        <SheetTitle>Review & upload secrets</SheetTitle>
        <SheetDescription>
          {`${plural(secretCount, "secret")} found${folderSummary}.`}
        </SheetDescription>
        {isOverRequestLimit && (
          <p className={styles.limitError}>
            These secrets exceed the 1 MB upload limit. Split them into smaller uploads.
          </p>
        )}
      </SheetHeader>
      <SheetBody inert={uploading}>
        <div className={styles.review}>
          {hasNestedErrors && (
            <Alert tone="bad" title="Some keys cannot be imported">
              <ul className={styles.errorList}>
                {nestedImport?.errors.map((error) => (
                  <li key={error}>{error}</li>
                ))}
              </ul>
            </Alert>
          )}
          <ScrollArea className={styles.tableFrame}>
            <Table className={styles.reviewTable} stickyHeader>
              <TableHeader>
                <TableRow>
                  <TableHead className={styles.halfColumn}>
                    {folderTree && folderTree.children.length > 0 ? (
                      <button
                        type="button"
                        className={styles.headButton}
                        aria-label={
                          areAllFoldersCollapsed
                            ? "Key: expand all folders"
                            : "Key: collapse all folders"
                        }
                        onClick={() =>
                          setCollapsedFolders(
                            areAllFoldersCollapsed
                              ? new Set()
                              : new Set(nestedImport?.folderPaths ?? [])
                          )
                        }
                      >
                        Key
                        <Icon
                          icon={areAllFoldersCollapsed ? ChevronsUpDownIcon : ChevronsDownUpIcon}
                          size="var(--cipher-size-icon-small)"
                        />
                      </button>
                    ) : (
                      "Key"
                    )}
                  </TableHead>
                  <TableHead>Value</TableHead>
                  <TableHead className={styles.actionColumn}>
                    <Tooltip
                      content={
                        areAllVisible ? "Hide all secret values" : "Reveal all secret values"
                      }
                    >
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        iconOnly
                        onClick={() =>
                          setVisibleSecretKeys(areAllVisible ? new Set() : new Set(allSecretKeys))
                        }
                      >
                        {areAllVisible ? <Icon icon={EyeOffIcon} /> : <Icon name="eye" />}
                        <span className={styles.srOnly}>
                          {areAllVisible ? "Hide all secret values" : "Reveal all secret values"}
                        </span>
                      </Button>
                    </Tooltip>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRows
                  count={reviewRows.length}
                  getKey={(index) => reviewRows[index].id}
                  renderRow={(index) => {
                    const row = reviewRows[index];
                    if (row.type === "folder") {
                      const { node } = row;
                      const isExpanded = !collapsedFolders.has(node.path);
                      return (
                        <TableRow className={styles.folderRow} aria-expanded={isExpanded}>
                          <TableCell>
                            <div className={styles.keyCell} style={indent(row.depth)}>
                              <button
                                type="button"
                                className={styles.folderButton}
                                aria-label={`${isExpanded ? "Collapse" : "Expand"} ${node.name}`}
                                data-expanded={isExpanded || undefined}
                                onClick={() => toggleSet(setCollapsedFolders, node.path)}
                              >
                                <span className={styles.glyph}>
                                  {isExpanded ? (
                                    <Icon
                                      name="folder-open"
                                      size="var(--cipher-size-icon-small)"
                                      {...kindTone("folder")}
                                    />
                                  ) : (
                                    <>
                                      <Icon
                                        name="folder"
                                        size="var(--cipher-size-icon-small)"
                                        data-kind="folder"
                                        className={`${kindTone("folder").className} ${styles.closedFolder}`}
                                      />
                                      <Icon
                                        name="chev-right"
                                        size="var(--cipher-size-icon-small)"
                                        className={styles.chevron}
                                      />
                                    </>
                                  )}
                                </span>
                                <span className={`${styles.truncate} ${styles.mono}`}>
                                  {node.name}
                                </span>
                              </button>
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className={`${styles.truncate} ${styles.mono} ${styles.muted}`}>
                              {joinSecretPath(scope.path, node.path)}
                            </div>
                          </TableCell>
                          <TableCell className={styles.actionColumn}>
                            <Tooltip
                              content={`${plural(node.secretCount, "secret")}, including subfolders`}
                            >
                              <button type="button" className={styles.countButton}>
                                {plural(node.secretCount, "secret")}
                              </button>
                            </Tooltip>
                          </TableCell>
                        </TableRow>
                      );
                    }
                    const { id, key, secretData } = row;
                    const isVisible = visibleSecretKeys.has(id);
                    const editedKey = keyOverrides[key] ?? key;
                    return (
                      <TableRow>
                        <TableCell>
                          <div
                            className={styles.keyCell}
                            style={folderTree ? indent(row.depth) : undefined}
                          >
                            <span className={styles.glyph}>
                              <Icon name="key" size="var(--cipher-size-icon-small)" />
                            </span>
                            {secretData.isFileSecret ? (
                              <Input
                                className={styles.keyInput}
                                aria-label={`Secret key for ${key}`}
                                value={editedKey}
                                invalid={!editedKey.trim()}
                                placeholder="Secret key"
                                autoComplete="off"
                                spellCheck={false}
                                onChange={(event) =>
                                  setKeyOverrides((prev) => ({
                                    ...prev,
                                    [key]: event.target.value
                                  }))
                                }
                              />
                            ) : (
                              <span className={`${styles.truncate} ${styles.mono}`}>{key}</span>
                            )}
                            {conflictEnvironments(id).length > 0 && (
                              <Badge
                                reason={
                                  shouldOverwrite
                                    ? `This key already exists in ${conflictEnvironments(id).join(", ")} and will be overwritten.`
                                    : `This key already exists in ${conflictEnvironments(id).join(", ")}. Choose whether to overwrite or skip it when you upload.`
                                }
                                tone="warn"
                              >
                                {shouldOverwrite ? "Overwrite" : "Conflict"}
                              </Badge>
                            )}
                            {secretData.comments.some(Boolean) && (
                              <Tooltip
                                content={
                                  <span className={styles.preWrap}>
                                    {secretData.comments.join("\n")}
                                  </span>
                                }
                              >
                                <span className={styles.glyph}>
                                  <Icon
                                    icon={MessageSquareIcon}
                                    size="var(--cipher-size-icon-small)"
                                    label="Comment"
                                  />
                                </span>
                              </Tooltip>
                            )}
                            {Boolean(secretData.tagSlugs?.length) && (
                              <Tooltip
                                content={
                                  <span className={`${styles.tooltipList} ${styles.mono}`}>
                                    {secretData.tagSlugs?.map((slug) => (
                                      <span key={slug}>{slug}</span>
                                    ))}
                                  </span>
                                }
                              >
                                <span className={styles.glyph}>
                                  <Icon
                                    icon={TagsIcon}
                                    size="var(--cipher-size-icon-small)"
                                    label="Tags"
                                  />
                                </span>
                              </Tooltip>
                            )}
                            {Boolean(secretData.secretMetadata?.length) && (
                              <Tooltip
                                content={
                                  <span className={`${styles.tooltipList} ${styles.mono}`}>
                                    {secretData.secretMetadata?.map((entry) => (
                                      <span key={entry.key}>{`${entry.key}=${entry.value}`}</span>
                                    ))}
                                  </span>
                                }
                              >
                                <span className={styles.glyph}>
                                  <Icon
                                    icon={CodeXmlIcon}
                                    size="var(--cipher-size-icon-small)"
                                    label="Metadata"
                                  />
                                </span>
                              </Tooltip>
                            )}
                            {secretData.skipMultilineEncoding === true && (
                              <Tooltip content="Multi-line encoding enabled">
                                <span className={styles.glyph}>
                                  <Icon
                                    icon={WrapTextIcon}
                                    size="var(--cipher-size-icon-small)"
                                    label="Multi-line encoding"
                                  />
                                </span>
                              </Tooltip>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className={`${styles.truncate} ${styles.mono} ${styles.valueCell}`}>
                            {isVisible
                              ? secretData.value || <span className={styles.muted}>EMPTY</span>
                              : mask}
                          </div>
                        </TableCell>
                        <TableCell className={styles.actionColumn}>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            iconOnly
                            onClick={() => toggleSet(setVisibleSecretKeys, id)}
                          >
                            {isVisible ? <Icon icon={EyeOffIcon} /> : <Icon name="eye" />}
                            <span className={styles.srOnly}>
                              {`${isVisible ? "Hide" : "Reveal"} ${key}`}
                            </span>
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  }}
                />
              </TableBody>
            </Table>
          </ScrollArea>
          <div className={flowStyles.valueField}>
            <span className={flowStyles.labelRow}>
              <FieldLabel htmlFor="import-target-environments">Target environments</FieldLabel>
              <Tooltip content="The environments the secrets should be added to">
                <span className={flowStyles.hint}>
                  <Icon
                    name="info"
                    size="var(--cipher-size-icon-small)"
                    label="About target environments"
                  />
                </span>
              </Tooltip>
            </span>
            <Combobox
              id="import-target-environments"
              label="Target environments"
              multiple
              options={scope.environments}
              value={selectedEnvs}
              placeholder="Select environments to upload to..."
              onValueChange={setSelectedEnvs}
            />
          </div>
          <span className={flowStyles.labelRow}>
            <FieldLabel htmlFor="import-overwrite-existing">Overwrite existing secrets</FieldLabel>
            <Tooltip content="When enabled, secrets that already exist in the target environment will be updated with the imported values. When disabled, you choose whether to overwrite or skip them when you upload.">
              <span className={flowStyles.hint}>
                <Icon
                  name="info"
                  size="var(--cipher-size-icon-small)"
                  label="About overwriting existing secrets"
                />
              </span>
            </Tooltip>
            <Switch
              id="import-overwrite-existing"
              checked={shouldOverwrite}
              onCheckedChange={setShouldOverwrite}
            />
          </span>
          {nestedJson && (
            <span className={flowStyles.labelRow}>
              <FieldLabel htmlFor="import-nested-as-folders">
                Import nested objects as folders
              </FieldLabel>
              <Tooltip
                content={`Each nested object becomes a folder relative to ${scope.path}, and its values become secrets in that folder. Arrays are stored as JSON strings, null as an empty value, and numbers and booleans as text.`}
              >
                <span className={flowStyles.hint}>
                  <Icon
                    name="info"
                    size="var(--cipher-size-icon-small)"
                    label="About importing nested objects"
                  />
                </span>
              </Tooltip>
              <Switch
                id="import-nested-as-folders"
                checked={shouldImportNested}
                onCheckedChange={setShouldImportNested}
              />
            </span>
          )}
        </div>
      </SheetBody>
      <SheetFooter>
        <Inline gap={8} justify="end">
          {!initialParsedSecrets && (
            <Button
              variant="outline"
              className={styles.push}
              onClick={handleBack}
              disabledReason={pendingReason}
            >
              Back
            </Button>
          )}
          <Button variant="ghost" onClick={onClose} disabledReason={pendingReason}>
            Cancel
          </Button>
          <Button
            loading={uploading}
            loadingLabel="Uploading…"
            disabledReason={uploadReason}
            onClick={handleUpload}
          >
            {`Upload ${plural(secretCount, "secret")}`}
          </Button>
        </Inline>
      </SheetFooter>
      <AlertDialog open={conflictsOpen} onOpenChange={setConflictsOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Resolve secret conflicts</AlertDialogTitle>
            <AlertDialogDescription>
              These secrets already exist in the target environments.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul className={styles.conflictList}>
            {conflicts.map(({ id, name, location }) => (
              <li key={id} className={styles.conflictItem}>
                <span className={styles.mono}>{name}</span>
                <span className={styles.conflictLocation}>{location}</span>
              </li>
            ))}
          </ul>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="outline"
              onClick={() => {
                setConflictsOpen(false);
                handleImport(false);
              }}
            >
              Skip conflicts
            </AlertDialogAction>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConflictsOpen(false);
                handleImport(true);
              }}
            >
              Overwrite conflicts
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SheetContent>
  );
}

export function ImportSecretsSheet(props: Props) {
  const { request, onClose } = props;
  const [shown, setShown] = useState(request);
  const [session, setSession] = useState(0);
  if (request && request !== shown) {
    setShown(request);
    setSession((current) => current + 1);
  }
  return (
    <Sheet
      open={Boolean(request)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      {shown && <ImportSecretsContent key={session} {...props} request={shown} closed={!request} />}
    </Sheet>
  );
}
