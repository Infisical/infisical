import { useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert, AlertDescription } from "@infisical/cipher/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
  DiscardChangesAlertDialog
} from "@infisical/cipher/ui/alert-dialog";
import { Badge, type BadgeTone } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { SecretValue } from "@infisical/cipher/ui/sensitive-editor";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Spinner } from "@infisical/cipher/ui/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@infisical/cipher/ui/table";
import { SmallText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { format, formatDistanceToNow } from "date-fns";
import { ActivityIcon, BanIcon, CloudIcon, MapPinIcon, RotateCcwIcon } from "lucide-react";

import {
  ProjectPermissionHoneyTokenActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { HONEY_TOKEN_CREDENTIAL_FIELDS, HONEY_TOKEN_MAP } from "@app/helpers/honeyTokens";
import { AlertResourceType } from "@app/hooks/api/alerts/types";
import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";
import type { THoneyTokenEvent } from "@app/hooks/api/honeyTokens/types";

import { useV4Adapter } from "../../../../data/adapters";
import type { Resource } from "../../secrets-model";
import {
  HONEY_TOKEN_DOCS_URL,
  HONEY_TOKEN_STEP_FIELDS,
  HONEY_TOKEN_STEPS,
  HoneyTokenAlertFields,
  HoneyTokenDetailsFields,
  HoneyTokenMappingFields,
  honeyTokenSchema,
  mappedKeysOf,
  mappingOf,
  useHoneyTokenAlert
} from "../flows/create-honey-token-flow";
import { ProviderLogo } from "../flows/provider-logo";
import { environmentLabel, Gate } from "../flows/shared";
import {
  HONEY_TOKEN_TRIGGER_ALERT,
  type TSavedFailureAlert,
  toSavedFailureAlert
} from "../secret-sync/failure-alert";
import { useManagedBlock } from "./permissions";
import type { RowActionHostProps } from "./types";

import styles from "./honey-token-actions.module.css";

type HoneyBlocks = {
  credentials?: string;
  edit?: string;
  reset?: string;
  revoke?: string;
  delete?: string;
};

type HoneyToken = Extract<Resource, { kind: "honey" }>;

const EDIT_STEPS = HONEY_TOKEN_STEPS.slice(1);
const EDIT_STEP_FIELDS = HONEY_TOKEN_STEP_FIELDS.slice(1);
const STATUS: Record<HoneyToken["status"], { label: string; tone: BadgeTone }> = {
  active: { label: "Active", tone: "ok" },
  triggered: { label: "Triggered", tone: "bad" },
  revoked: { label: "Revoked", tone: "soft" },
  unavailable: { label: "Unavailable", tone: "warn" }
};
const REVOKE_DESCRIPTIONS: Record<HoneyTokenType, string> = {
  [HoneyTokenType.AWS]:
    "Revokes the AWS IAM credentials and removes the decoy secrets from this environment.",
  [HoneyTokenType.OpenAI]:
    "Deletes the decoy OpenAI API key and removes the decoy secret from this environment."
};

const typeOf = (token: HoneyToken) => token.type ?? HoneyTokenType.AWS;

const isDecoyOf = (token: HoneyToken) => (resource: Resource) =>
  resource.kind === "secret" &&
  Boolean(resource.honeyToken) &&
  resource.project === token.project &&
  resource.environment === token.environment &&
  resource.path === token.path &&
  token.mappedKeys.includes(resource.name);

type EditHoneyTokenProps = {
  token: HoneyToken;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (
    value: Pick<HoneyToken, "name" | "description" | "mappedKeys" | "triggerAlertUpdate">
  ) => void;
  block?: string;
};

function EditHoneyTokenSheet({
  token,
  open,
  onOpenChange,
  onSave,
  block,
  triggerAlert,
  triggerAlertUnavailable
}: EditHoneyTokenProps & {
  triggerAlert?: TSavedFailureAlert;
  triggerAlertUnavailable: boolean;
}) {
  const [savedAlert] = useState(triggerAlert);
  const alert = useHoneyTokenAlert({
    projectId: token.project,
    environment: token.environment,
    secretPath: token.path,
    saved: savedAlert,
    unavailable: triggerAlertUnavailable,
    enabledByDefault: false
  });
  const type = typeOf(token);
  const [initialMapping] = useState(() => mappingOf(type, token.mappedKeys));
  const [draft, setDraft] = useState({
    name: token.name,
    description: token.description,
    secretsMapping: initialMapping
  });
  const [step, setStep] = useState(0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const saved = useRef(false);
  const closing = useRef(false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty:
      draft.name !== token.name ||
      draft.description !== token.description ||
      JSON.stringify(draft.secretsMapping) !== JSON.stringify(initialMapping) ||
      alert.isDirty,
    onDiscard: () => onOpenChange(false)
  });
  const validate = (index: number) => {
    const parsed = honeyTokenSchema(type).safeParse({ ...draft, environment: token.environment });
    const issues: Record<string, string> = {};
    if (!parsed.success)
      parsed.error.issues.forEach((issue) => {
        const key = issue.path.join(".");
        if (EDIT_STEP_FIELDS[index].includes(String(issue.path[0])) && !issues[key])
          issues[key] = issue.message;
      });
    setErrors(issues);
    return Object.keys(issues).length === 0;
  };
  const fields = (key: (typeof EDIT_STEPS)[number]["key"]) => {
    if (key === "alerts")
      return (
        <HoneyTokenAlertFields
          alert={alert}
          projectId={token.project}
          resourceId={token.id}
          saved={savedAlert}
          unavailable={triggerAlertUnavailable}
        />
      );
    return key === "mapping" ? (
      <HoneyTokenMappingFields
        type={type}
        mapping={draft.secretsMapping}
        errors={errors}
        onChange={(secretsMapping) => {
          setDraft((value) => ({ ...value, secretsMapping }));
          setErrors({});
        }}
      />
    ) : (
      <HoneyTokenDetailsFields
        name={draft.name}
        description={draft.description}
        errors={errors}
        onChange={(value) => {
          setDraft((currentDraft) => ({ ...currentDraft, ...value }));
          if (value.name !== undefined) setErrors({});
        }}
      />
    );
  };
  return (
    <>
      <MultiStep
        variant="sheet"
        completeVariant="accent"
        layout="aside"
        open={open}
        onCancel={() => {
          closing.current = true;
        }}
        onOpenChange={(next) => {
          closing.current = false;
          if (next) return;
          if (saved.current) onOpenChange(false);
          else requestDiscard();
        }}
        step={step}
        onStepChange={(next) => {
          if (closing.current) return;
          setErrors({});
          setStep(next);
        }}
        media={<ProviderLogo image={HONEY_TOKEN_MAP[type].image} size={32} />}
        title={`Edit ${HONEY_TOKEN_MAP[type].name} honey token`}
        badges={<DocumentationLink href={HONEY_TOKEN_DOCS_URL} subject="honey tokens" />}
        completeLabel="Update honey token"
        onComplete={() => {
          saved.current = true;
          onSave({
            name: draft.name.trim(),
            description: draft.description.trim(),
            mappedKeys: mappedKeysOf(type, draft.secretsMapping),
            triggerAlertUpdate: alert.canManage ? { saved: savedAlert, ...alert.draft } : undefined
          });
        }}
        steps={EDIT_STEPS.map((entry, index) => ({
          title: entry.name,
          heading: entry.title,
          validate: entry.key === "alerts" ? alert.validate : () => validate(index),
          disabledReason: index === EDIT_STEPS.length - 1 ? block : undefined,
          content: fields(entry.key)
        }))}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
}

function EditHoneyTokenFlow(props: EditHoneyTokenProps) {
  const alerts = useV4Adapter("certManagerSettings").useAlerts({
    resourceType: AlertResourceType.HoneyToken,
    resourceId: props.token.id,
    projectId: props.token.project
  });
  if (alerts.isPending) return null;
  return (
    <EditHoneyTokenSheet
      {...props}
      triggerAlert={toSavedFailureAlert(alerts.data, HONEY_TOKEN_TRIGGER_ALERT)}
      triggerAlertUnavailable={Boolean(alerts.error)}
    />
  );
}

function RevokeHoneyTokenDialog({
  token,
  open,
  onOpenChange,
  onRevoke,
  block
}: {
  token: HoneyToken;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRevoke: () => void;
  block?: string;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className={styles.wideDialog} confirmText="revoke">
        <AlertDialogHeader>
          <AlertDialogTitle>{`Are you sure you want to revoke ${token.name}?`}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <Alert tone="bad">
              <AlertDescription>
                {`${REVOKE_DESCRIPTIONS[typeOf(token)]} The record and its events are kept for audit.`}
              </AlertDescription>
            </Alert>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Gate reason={block}>
            <AlertDialogAction variant="destructive" disabled={Boolean(block)} onClick={onRevoke}>
              Revoke
            </AlertDialogAction>
          </Gate>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function DeleteHoneyTokenDialog({
  token,
  open,
  onOpenChange,
  onDelete,
  block
}: {
  token: HoneyToken;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDelete: () => void;
  block?: string;
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className={styles.wideDialog} confirmText="delete">
        <AlertDialogHeader>
          <AlertDialogTitle>{`Are you sure you want to delete ${token.name}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            This removes the revoked honey token from the dashboard and permanently deletes its
            event history.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Gate reason={block}>
            <AlertDialogAction variant="destructive" disabled={Boolean(block)} onClick={onDelete}>
              Delete
            </AlertDialogAction>
          </Gate>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

const NONE = <span className={styles.muted}>None</span>;

const EVENTS_PAGE_SIZE = 20;

function HoneyTokenEvents({
  type,
  events,
  totalCount,
  isPending,
  error,
  page,
  onPageChange
}: {
  type: HoneyTokenType;
  events: THoneyTokenEvent[];
  totalCount: number;
  isPending: boolean;
  error: unknown;
  page: number;
  onPageChange: (page: number) => void;
}) {
  // A first-use token learns only that its key was used, never where from.
  const isPerUse = HONEY_TOKEN_MAP[type].supportsReset;
  let content = (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Timestamp</TableHead>
          <TableHead>Action</TableHead>
          {isPerUse ? (
            <>
              <TableHead>Region</TableHead>
              <TableHead>IP address</TableHead>
              <TableHead>User agent</TableHead>
            </>
          ) : (
            <>
              <TableHead>Key ID</TableHead>
              <TableHead>Detected</TableHead>
            </>
          )}
        </TableRow>
      </TableHeader>
      <TableBody>
        {events.map((event) => {
          const meta = event.metadata;
          const date = new Date(meta?.eventTime ?? event.createdAt);
          const detected = new Date(meta?.detectedAt ?? event.createdAt);
          return (
            <TableRow key={event.id}>
              <TableCell className={styles.nowrap}>
                <Tooltip content={format(date, "MMMM do, yyyy 'at' h:mm:ss a")}>
                  <span>{formatDistanceToNow(date, { addSuffix: true })}</span>
                </Tooltip>
              </TableCell>
              <TableCell>
                {meta?.eventName ? <Badge tone="outline">{meta.eventName}</Badge> : NONE}
              </TableCell>
              {isPerUse ? (
                <>
                  <TableCell className={styles.nowrap}>{meta?.awsRegion ?? NONE}</TableCell>
                  <TableCell className={styles.mono}>{meta?.sourceIp ?? NONE}</TableCell>
                  <TableCell>
                    {meta?.userAgent ? (
                      <span className={styles.agent} title={meta.userAgent}>
                        {meta.userAgent}
                      </span>
                    ) : (
                      NONE
                    )}
                  </TableCell>
                </>
              ) : (
                <>
                  <TableCell className={styles.mono}>{meta?.keyId ?? NONE}</TableCell>
                  <TableCell className={styles.nowrap}>
                    <Tooltip content={format(detected, "MMMM do, yyyy 'at' h:mm:ss a")}>
                      <span>{formatDistanceToNow(detected, { addSuffix: true })}</span>
                    </Tooltip>
                  </TableCell>
                </>
              )}
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
  if (isPending) content = <Spinner label="Loading honey token events" />;
  else if (error)
    content = (
      <Alert tone="bad" title="Honey token events couldn't be loaded">
        Check your connection and reopen this honey token.
      </Alert>
    );
  else if (events.length === 0)
    content = <EmptyState icon="inbox" title="No events recorded yet" />;
  return (
    <section className={styles.section}>
      <div className={styles.sectionHead}>
        <span className={styles.muted}>
          <Icon icon={ActivityIcon} />
        </span>
        <p className={styles.sectionTitle}>Events</p>
        {totalCount > 0 && <Badge tone="outline">{totalCount}</Badge>}
      </div>
      {content}
      {!error && totalCount > EVENTS_PAGE_SIZE && (
        <Pagination
          label="Honey token event pages"
          variant="compact"
          page={page}
          onPageChange={onPageChange}
          total={totalCount}
          pageSize={EVENTS_PAGE_SIZE}
        />
      )}
    </section>
  );
}

function HoneyTokenDetailsSheet({
  token,
  credentials,
  open,
  onOpenChange,
  onReset,
  onRevoke,
  onDelete,
  blocks
}: {
  token: HoneyToken;
  credentials: Record<string, string | undefined>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReset: () => void;
  onRevoke: () => void;
  onDelete: () => void;
  blocks: HoneyBlocks;
}) {
  const [confirm, setConfirm] = useState<"reset" | "revoke" | "delete">();
  const isTriggered = token.status === "triggered";
  const isRevoked = token.status === "revoked";
  const type = typeOf(token);
  const { supportsReset } = HONEY_TOKEN_MAP[type];
  const credentialFields = HONEY_TOKEN_CREDENTIAL_FIELDS[type];
  const created = new Date(token.createdAt);
  const [eventsPage, setEventsPage] = useState(1);
  const eventsQuery = useV4Adapter("secrets").useHoneyTokenEvents({
    honeyTokenId: token.id,
    projectId: token.project,
    offset: (eventsPage - 1) * EVENTS_PAGE_SIZE,
    limit: EVENTS_PAGE_SIZE,
    enabled: open
  });
  const openEvents = eventsQuery.data?.totalCount ?? 0;
  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent className={styles.detailsSheet}>
          <SheetHeader>
            <div className={styles.titleRow}>
              <ProviderLogo image={HONEY_TOKEN_MAP[type].image} size={40} />
              <div className={styles.titleText}>
                <div className={styles.titleLine}>
                  <SheetTitle className={styles.truncate}>{token.name}</SheetTitle>
                  <Badge tone={STATUS[token.status].tone}>
                    {isTriggered && <Icon name="alert" />}
                    {STATUS[token.status].label}
                  </Badge>
                </div>
                <SmallText muted>{token.description || `${token.provider} Token`}</SmallText>
              </div>
            </div>
          </SheetHeader>
          <SheetBody>
            <div className={styles.body}>
              <div className={styles.facts}>
                <div className={styles.badges}>
                  <Tooltip content={format(created, "MMMM do, yyyy 'at' h:mm a")}>
                    <Badge tone="soft">
                      <Icon name="calendar" />
                      {`Created ${formatDistanceToNow(created, { addSuffix: true })}`}
                    </Badge>
                  </Tooltip>
                  <Badge tone="soft">
                    <Icon icon={MapPinIcon} />
                    {environmentLabel(token.environment)}
                    {token.path !== "/" && <span className={styles.mono}>{token.path}</span>}
                  </Badge>
                  {type === HoneyTokenType.OpenAI && token.openaiProjectId && (
                    <Badge tone="soft">
                      <Icon icon={CloudIcon} />
                      Project
                      <span className={styles.mono}>{token.openaiProjectId}</span>
                    </Badge>
                  )}
                  {eventsQuery.data && (
                    <Badge tone="soft">
                      <Icon name="honey" />
                      {`${openEvents} open event${openEvents === 1 ? "" : "s"}`}
                    </Badge>
                  )}
                  <Badge tone="soft">
                    <Icon name="clock" />
                    {`Active for ${formatDistanceToNow(created)}`}
                  </Badge>
                </div>
                {isRevoked && (
                  <Alert tone="info" title="Honey token revoked">
                    {type === HoneyTokenType.OpenAI
                      ? "The decoy OpenAI API key is deleted and the decoy secret removed. The record and its events are kept for audit."
                      : "The AWS IAM credentials are revoked and the decoy secrets removed. The record and its events are kept for audit."}
                  </Alert>
                )}
                {token.status === "unavailable" && (
                  <Alert tone="warn" title="Honey token unavailable">
                    {token.lastCheckError ||
                      "This honey token can no longer trigger. Revoke it and create a new one."}
                  </Alert>
                )}
                {token.status !== "unavailable" && !isRevoked && token.lastCheckError && (
                  <Alert tone="warn" title="Infisical couldn't check this honey token">
                    {token.lastCheckError}
                  </Alert>
                )}
                {isTriggered && (
                  <Alert tone="warn" title="What to do now?">
                    <p className={styles.paragraph}>
                      {supportsReset
                        ? "If this is a false alarm, reset the honey token to make it active again."
                        : "This honey token reports only its first use, so it can't be reset. If this is a false alarm, revoke it and create a new one."}
                    </p>
                    <p className={styles.paragraph}>
                      If it is suspicious, follow your incident response plan, rotate any real
                      secrets stored alongside it, then revoke and replace the honey token.
                    </p>
                  </Alert>
                )}
              </div>
              {!isRevoked &&
                (credentialFields.some((field) => credentials[field.key]) ? (
                  <div className={styles.credentials}>
                    {credentialFields.map(({ key, label }) => {
                      const value = credentials[key];
                      return (
                        value && (
                          <Field key={key} label={label}>
                            <SecretValue value={value} label={label} />
                          </Field>
                        )
                      );
                    })}
                  </div>
                ) : (
                  <SmallText muted>{blocks.credentials ?? "No credentials available."}</SmallText>
                ))}
              <HoneyTokenEvents
                type={type}
                events={eventsQuery.data?.events ?? []}
                totalCount={openEvents}
                isPending={eventsQuery.isPending}
                error={eventsQuery.error}
                page={eventsPage}
                onPageChange={setEventsPage}
              />
            </div>
          </SheetBody>
          {isRevoked && (
            <SheetFooter>
              <Inline justify="end">
                <Button
                  variant="destructive"
                  disabledReason={blocks.delete}
                  onClick={() => setConfirm("delete")}
                >
                  <Icon name="trash" />
                  Delete
                </Button>
              </Inline>
            </SheetFooter>
          )}
          {!isRevoked && (
            <SheetFooter>
              <Inline justify="between">
                <span>
                  {isTriggered && supportsReset && (
                    <Button
                      variant="outline"
                      disabledReason={blocks.reset}
                      onClick={() => setConfirm("reset")}
                    >
                      <Icon icon={RotateCcwIcon} />
                      Reset
                    </Button>
                  )}
                </span>
                <Button
                  variant="destructive"
                  disabledReason={blocks.revoke}
                  onClick={() => setConfirm("revoke")}
                >
                  <Icon icon={BanIcon} />
                  Revoke
                </Button>
              </Inline>
            </SheetFooter>
          )}
        </SheetContent>
      </Sheet>
      <AlertDialog
        open={confirm === "reset"}
        onOpenChange={(next) => {
          if (!next) setConfirm(undefined);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia>
              <Icon icon={RotateCcwIcon} size={20} />
            </AlertDialogMedia>
            <AlertDialogTitle>{`Reset ${token.name}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              Sets the status back to active and hides past events, so it can trigger again.
              Credentials are unchanged.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Gate reason={blocks.reset}>
              <AlertDialogAction disabled={Boolean(blocks.reset)} onClick={onReset}>
                Reset
              </AlertDialogAction>
            </Gate>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <RevokeHoneyTokenDialog
        token={token}
        open={confirm === "revoke"}
        onOpenChange={(next) => {
          if (!next) setConfirm(undefined);
        }}
        onRevoke={() => {
          setConfirm(undefined);
          onRevoke();
        }}
        block={blocks.revoke}
      />
      <DeleteHoneyTokenDialog
        token={token}
        open={confirm === "delete"}
        onOpenChange={(next) => {
          if (!next) setConfirm(undefined);
        }}
        onDelete={() => {
          setConfirm(undefined);
          onDelete();
        }}
        block={blocks.delete}
      />
    </>
  );
}

export function HoneyTokenActions({
  action,
  onClose,
  scope,
  resources,
  onApply
}: RowActionHostProps<"honey">) {
  const [shown, setShown] = useState(action);
  const [session, setSession] = useState(0);
  if (action && action !== shown) {
    setShown(action);
    setSession(session + 1);
  }
  const blockFor = useManagedBlock(scope.project);
  const honeyBlock = (honeyAction: ProjectPermissionHoneyTokenActions, verb: string) =>
    shown
      ? blockFor(
          ProjectPermissionSub.HoneyTokens,
          honeyAction,
          { environment: shown.entry.environment, secretPath: shown.entry.path },
          verb
        )
      : undefined;
  const blocks: HoneyBlocks = {
    credentials: honeyBlock(
      ProjectPermissionHoneyTokenActions.ReadCredentials,
      "view this honey token's credentials"
    ),
    edit: honeyBlock(ProjectPermissionHoneyTokenActions.Edit, "edit this honey token"),
    reset: honeyBlock(ProjectPermissionHoneyTokenActions.Reset, "reset this honey token"),
    revoke: honeyBlock(ProjectPermissionHoneyTokenActions.Revoke, "revoke this honey token"),
    delete: honeyBlock(ProjectPermissionHoneyTokenActions.Revoke, "delete this honey token")
  };
  const { data: loadedCredentials } = useV4Adapter("secrets").useHoneyTokenCredentials({
    honeyTokenId: shown?.entry.id ?? "",
    projectId: scope.project,
    enabled: action?.action === "details" && !blocks.credentials
  });
  if (!shown) return null;
  const open = Boolean(action);
  const token =
    resources.find(
      (resource): resource is HoneyToken =>
        resource.kind === "honey" && resource.id === shown.entry.id
    ) ?? shown.entry;
  const onOpenChange = (next: boolean) => {
    if (!next) onClose();
  };
  const revoke = () =>
    onApply(
      (current) =>
        current
          .filter((resource) => !isDecoyOf(token)(resource))
          .map((resource) =>
            resource.kind === "honey" && resource.id === token.id
              ? { ...resource, status: "revoked" as const, updatedAt: new Date().toISOString() }
              : resource
          ),
      {
        title: `Successfully revoked honey token "${token.name}"`
      }
    );

  const remove = () =>
    onApply(
      (current) =>
        current.filter((resource) => !(resource.kind === "honey" && resource.id === token.id)),
      { title: `Successfully deleted honey token "${token.name}"` }
    );

  if (shown.action === "edit")
    return (
      <EditHoneyTokenFlow
        key={session}
        token={token}
        open={open}
        onOpenChange={onOpenChange}
        block={blocks.edit}
        onSave={(value) => {
          const renamed = new Map(
            token.mappedKeys.map((key, index) => [key, value.mappedKeys[index] ?? key])
          );
          onApply(
            (current) =>
              current.map((resource) => {
                if (resource.kind === "honey" && resource.id === token.id)
                  return { ...resource, ...value, updatedAt: new Date().toISOString() };
                if (isDecoyOf(token)(resource))
                  return { ...resource, name: renamed.get(resource.name) ?? resource.name };
                return resource;
              }),
            { title: `Successfully updated ${HONEY_TOKEN_MAP[typeOf(token)].name} Honey Token` }
          );
          onClose();
        }}
      />
    );

  if (shown.action === "delete")
    return (
      <DeleteHoneyTokenDialog
        token={token}
        open={open}
        onOpenChange={onOpenChange}
        block={blocks.delete}
        onDelete={() => {
          remove();
          onClose();
        }}
      />
    );

  if (shown.action === "revoke")
    return (
      <RevokeHoneyTokenDialog
        token={token}
        open={open}
        onOpenChange={onOpenChange}
        block={blocks.revoke}
        onRevoke={() => {
          revoke();
          onClose();
        }}
      />
    );

  const credentials = Object.fromEntries(
    HONEY_TOKEN_CREDENTIAL_FIELDS[typeOf(token)].map(({ key }) => [key, loadedCredentials?.[key]])
  );
  return (
    <HoneyTokenDetailsSheet
      token={token}
      key={session}
      credentials={credentials}
      open={open}
      onOpenChange={onOpenChange}
      onRevoke={revoke}
      onDelete={() => {
        remove();
        onClose();
      }}
      blocks={blocks}
      onReset={() =>
        onApply(
          (current) =>
            current.map((resource) =>
              resource.kind === "honey" && resource.id === token.id
                ? { ...resource, status: "active" as const }
                : resource
            ),
          { title: `Honey token "${token.name}" has been reset` }
        )
      }
    />
  );
}
