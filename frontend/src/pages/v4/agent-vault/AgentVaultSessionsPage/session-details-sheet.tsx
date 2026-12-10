import { useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { Detail, DetailLabel, DetailValue } from "@infisical/cipher/ui/detail";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@infisical/cipher/ui/hover-card";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList, List, ListRow } from "@infisical/cipher/ui/list";
import { Loader } from "@infisical/cipher/ui/loader";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Meta, SmallText, StatusText } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { Link } from "@tanstack/react-router";

import { hostPatternOf } from "@app/components/agent-vault/service-sheet/serviceSchema";
import { mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";
import { AgentVaultMemberType, AgentVaultSessionStatus } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultSession, TAgentVaultSessionActor } from "@app/hooks/api/agentVault/types";

import { MetadataEditor } from "../../access/org/metadata-editor";
import { readableFailure, saved } from "../../access/toast";
import { NoExpiry } from "../../components/no-expiry";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { McpAppLine } from "../resources/mcp-app";
import { ServiceIcon } from "../resources/shared";
import { AppSessionAccess, AppSessionExpiry } from "./app-session";
import { SessionLlmCostDetail } from "./session-llm-usage";
import { SessionLogsPanel } from "./session-logs-panel";
import {
  actorName,
  actorSubtitle,
  appOf,
  canEditSession,
  formatSessionExpiry,
  formatTimestamp,
  inlineServiceHookText,
  inlineServiceTarget,
  isSameSessionMetadata,
  metadataRecordToRows,
  metadataRowsToRecord,
  SESSION_STATUS,
  sessionInlineServices,
  sessionInlineSkills,
  sessionLabelSchema,
  sessionMetadataErrors,
  sessionNamedServices,
  sessionNamedSkills,
  type TMetadataErrors,
  useCanActOnSession
} from "./sessions";

const ActorValue = ({ actor }: { actor: TAgentVaultSessionActor }) => {
  const isDeleted = actor.id === null;
  const subtitle = actorSubtitle(actor);
  return (
    <Inline gap={8} align="center" wrap={false} style={{ minWidth: 0 }}>
      <Icon name={actor.type === AgentVaultMemberType.MachineIdentity ? "machine" : "user"} />
      <Stack gap={0} style={{ minWidth: 0 }}>
        <span>{isDeleted ? `${actorName(actor)} (deleted)` : actorName(actor)}</span>
        {subtitle && !isDeleted && subtitle !== actorName(actor) && (
          <Meta mono={false}>{subtitle}</Meta>
        )}
      </Stack>
    </Inline>
  );
};

const SHOWN_NAMED_SERVICES = 2;
const SHOWN_INLINE_SERVICES = 1;
const SHOWN_SKILLS = 2;

type TListedService = {
  id: string;
  name: string;
  media: React.ReactNode;
  tooltip: string;
  detail: string | null;
};

const ServiceList = ({
  label,
  caption,
  shown,
  services
}: {
  label: string;
  caption: string;
  shown: number;
  services: TListedService[];
}) => {
  const more = services.slice(shown);
  return (
    <Inline gap={16} align="center">
      {services.slice(0, shown).map((service) => (
        <Tooltip key={service.id} content={service.tooltip}>
          <Inline gap={8} align="center" wrap={false} tabIndex={0} style={{ minWidth: 0 }}>
            {service.media}
            <span className="truncate">{service.name}</span>
          </Inline>
        </Tooltip>
      ))}
      {more.length > 0 && (
        <HoverCard openDelay={150} closeDelay={100}>
          <HoverCardTrigger asChild>
            <Button variant="link" underline="hover">{`+${more.length} more`}</Button>
          </HoverCardTrigger>
          <HoverCardContent align="start">
            <Stack gap={8}>
              <SmallText muted>{caption}</SmallText>
              <List label={label} variant="bare" size="sm">
                {more.map((service) => (
                  <ListRow
                    key={service.id}
                    value={service.id}
                    label={service.name}
                    title={service.name}
                    description={service.detail ?? undefined}
                    media={service.media}
                  />
                ))}
              </List>
            </Stack>
          </HoverCardContent>
        </HoverCard>
      )}
    </Inline>
  );
};

const EditSessionDialog = ({
  orgId,
  projectId,
  session,
  onClose
}: {
  orgId: string;
  projectId: string;
  session: TAgentVaultSession;
  onClose: () => void;
}) => {
  const update = useV4Adapter("agentVault").useUpdateSession(orgId, projectId);
  const [initialRows] = useState(() => metadataRecordToRows(session.metadata));
  const [label, setLabel] = useState(session.label ?? "");
  const [labelError, setLabelError] = useState<string>();
  const [entries, setEntries] = useState(initialRows);
  const [errors, setErrors] = useState<TMetadataErrors>();
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty:
      label !== (session.label ?? "") || JSON.stringify(entries) !== JSON.stringify(initialRows),
    onDiscard: onClose
  });

  const submit = async () => {
    const nextLabel = sessionLabelSchema.parse(label) || null;
    const metadata = metadataRowsToRecord(entries);
    const labelChanged = nextLabel !== (session.label ?? null);
    const metadataChanged = !isSameSessionMetadata(metadata, session.metadata);
    if (!labelChanged && !metadataChanged) {
      onClose();
      return;
    }
    await update
      .mutateAsync({
        sessionId: session.id,
        ...(labelChanged && { label: nextLabel }),
        ...(metadataChanged && { metadata })
      })
      .catch(readableFailure("Couldn't save the session"));
    saved("Session updated");
    onClose();
  };

  return (
    <>
      <MultiStep
        variant="dialog"
        completeVariant="accent"
        title="Edit session"
        open
        onOpenChange={(next) => {
          if (next || update.isPending) return;
          requestDiscard();
        }}
        completeLabel="Save"
        onComplete={submit}
        steps={[
          {
            title: "Session",
            validate: () => {
              const parsed = sessionLabelSchema.safeParse(label);
              const next = sessionMetadataErrors(entries);
              setLabelError(parsed.success ? undefined : parsed.error.issues[0]?.message);
              setErrors(next);
              if (!parsed.success) return false;
              if (!next) return true;
              const message =
                next.list ?? next.rows.map((row) => row.key ?? row.value).find(Boolean);
              return message ? { message } : false;
            },
            content: (
              <Stack gap={16}>
                <Field label="Label" optional error={labelError}>
                  <Input
                    value={label}
                    placeholder="Nightly deploy"
                    invalid={Boolean(labelError)}
                    onChange={(event) => {
                      setLabel(event.target.value);
                      setLabelError(undefined);
                    }}
                  />
                </Field>
                <MetadataEditor
                  boxed
                  addLabel="Add metadata"
                  entries={entries}
                  errors={errors?.rows}
                  onChange={(next) => {
                    setEntries(next);
                    setErrors(undefined);
                  }}
                />
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        description="Your changes to this session will be lost."
      />
    </>
  );
};

const SHOWN_METADATA = 2;

const MetadataDetail = ({ session }: { session: TAgentVaultSession }) => {
  const entries = Object.entries(session.metadata);
  if (entries.length === 0) return null;
  const more = entries.slice(SHOWN_METADATA);
  return (
    <Detail>
      <DetailLabel>Metadata</DetailLabel>
      <DetailValue>
        <Stack gap={0}>
          {entries.slice(0, SHOWN_METADATA).map(([key, value]) => (
            <span key={key} className="truncate" title={`${key}: ${value}`}>
              <Meta mono={false}>{key}</Meta> {value}
            </span>
          ))}
          {more.length > 0 && (
            <Inline>
              <HoverCard openDelay={150} closeDelay={100}>
                <HoverCardTrigger asChild>
                  <Button variant="link" underline="hover">{`+${more.length} more`}</Button>
                </HoverCardTrigger>
                <HoverCardContent align="start">
                  <DataList variant="props" density="compact" items={more} />
                </HoverCardContent>
              </HoverCard>
            </Inline>
          )}
        </Stack>
      </DetailValue>
    </Detail>
  );
};

const SkillDetails = ({ session }: { session: TAgentVaultSession }) => {
  const namedSkills = sessionNamedSkills(session);
  const inlineSkills = sessionInlineSkills(session);
  return (
    <>
      {namedSkills.length > 0 && (
        <Detail>
          <DetailLabel>Skills</DetailLabel>
          <DetailValue>
            <ServiceList
              label="Skills"
              caption="The project's skills, named when the session was created."
              shown={SHOWN_SKILLS}
              services={namedSkills.map((skill) => ({
                id: skill.id,
                name: skill.name,
                media: <Icon name="book" />,
                tooltip: `A project skill this session names. ${skill.description}`,
                detail: skill.description
              }))}
            />
          </DetailValue>
        </Detail>
      )}
      {inlineSkills.length > 0 && (
        <Detail>
          <DetailLabel>Inline skills</DetailLabel>
          <DetailValue>
            <ServiceList
              label="Inline skills"
              caption="Sent with the session when it was created."
              shown={SHOWN_SKILLS}
              services={inlineSkills.map((skill) => ({
                id: skill.id,
                name: skill.name,
                media: <Icon name="book" />,
                tooltip: `Sent with this session when it was created. ${skill.description}`,
                detail: skill.description
              }))}
            />
          </DetailValue>
        </Detail>
      )}
    </>
  );
};

const SessionStrip = ({
  orgId,
  projectId,
  session
}: {
  orgId: string;
  projectId: string;
  session: TAgentVaultSession;
}) => {
  const hasExpired = Boolean(
    session.expiresAt && new Date(session.expiresAt).getTime() <= Date.now()
  );
  const inlineServices = sessionInlineServices(session);
  const namedServices = sessionNamedServices(session);
  const app = appOf(session);
  return (
    <Grid gap={16} role="group" aria-label="Session details">
      {app && (
        <Detail>
          <DetailLabel>App</DetailLabel>
          <DetailValue>
            <McpAppLine app={app} />
          </DetailValue>
        </Detail>
      )}
      <Detail>
        <DetailLabel>
          {session.actor.type === AgentVaultMemberType.MachineIdentity
            ? "Machine identity"
            : "User"}
        </DetailLabel>
        <DetailValue>
          <ActorValue actor={session.actor} />
        </DetailValue>
      </Detail>
      {session.onBehalfOf && (
        <Detail>
          <DetailLabel>On behalf of</DetailLabel>
          <DetailValue>
            <ActorValue actor={{ ...session.onBehalfOf, type: AgentVaultMemberType.User }} />
          </DetailValue>
        </Detail>
      )}
      {app && (
        <Detail>
          <DetailLabel>Services</DetailLabel>
          <DetailValue>
            <AppSessionAccess session={session} />
          </DetailValue>
        </Detail>
      )}
      {session.accessBundle && (
        <Detail>
          <DetailLabel>Access bundle</DetailLabel>
          <DetailValue>
            {session.accessBundle.id ? (
              <Button
                variant="link"
                underline="hover"
                icon="package"
                asChild
                style={{ maxWidth: "100%" }}
                title={session.accessBundle.name}
              >
                <Link
                  to={v4Path(
                    "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId"
                  )}
                  params={{ orgId, projectId, accessBundleId: session.accessBundle.id }}
                  search={allResourcesSearch}
                >
                  <span className="truncate">{session.accessBundle.name}</span>
                </Link>
              </Button>
            ) : (
              <Meta mono={false}>{`${session.accessBundle.name} (deleted)`}</Meta>
            )}
          </DetailValue>
        </Detail>
      )}
      {namedServices.length > 0 && (
        <Detail>
          <DetailLabel>Services</DetailLabel>
          <DetailValue>
            <ServiceList
              label="Services"
              caption="The project's services, named when the session was created."
              shown={SHOWN_NAMED_SERVICES}
              services={namedServices.map((service) => ({
                id: service.id,
                name: service.name,
                media: <ServiceIcon hostPattern={service.hostPattern} serviceType={service.type} />,
                tooltip: service.description
                  ? `A project service this session names. ${service.description}`
                  : "A project service this session names",
                detail: service.description
              }))}
            />
          </DetailValue>
        </Detail>
      )}
      {inlineServices.length > 0 && (
        <Detail>
          <DetailLabel>Inline services</DetailLabel>
          <DetailValue>
            <ServiceList
              label="Inline services"
              caption="Sent with the session when it was created."
              shown={SHOWN_INLINE_SERVICES}
              services={inlineServices.map((service) => {
                const target = inlineServiceTarget(service);
                const hookText = inlineServiceHookText(service);
                return {
                  id: service.id,
                  name: service.name,
                  media: (
                    <ServiceIcon hostPattern={hostPatternOf(service)} serviceType={service.type} />
                  ),
                  tooltip: `Sent with this session when it was created, for ${target}.${
                    hookText ? ` ${hookText}` : ""
                  }`,
                  detail:
                    [target === service.name ? null : target, hookText]
                      .filter(Boolean)
                      .join(" · ") || null
                };
              })}
            />
          </DetailValue>
        </Detail>
      )}
      <SkillDetails session={session} />
      <Detail>
        <DetailLabel>Created</DetailLabel>
        <DetailValue>{formatTimestamp(session.createdAt)}</DetailValue>
      </Detail>
      {session.revokedAt && (
        <Detail>
          <DetailLabel>Revoked</DetailLabel>
          <DetailValue>{formatTimestamp(session.revokedAt)}</DetailValue>
        </Detail>
      )}
      {session.status !== AgentVaultSessionStatus.Revoked && (
        <Detail>
          <DetailLabel>{hasExpired && !app ? "Expired" : "Expires"}</DetailLabel>
          <DetailValue>
            {app && <AppSessionExpiry app={app} />}
            {!app && session.expiresAt && (
              <Tooltip content={formatTimestamp(session.expiresAt)}>
                <span>{formatSessionExpiry(session.expiresAt)}</span>
              </Tooltip>
            )}
            {!app && !session.expiresAt && <NoExpiry />}
          </DetailValue>
        </Detail>
      )}
      {session.stats && (
        <Detail>
          <DetailLabel>Requests</DetailLabel>
          <DetailValue>
            {session.stats.requests.toLocaleString()}
            {session.stats.brokered !== null &&
              ` (${session.stats.brokered.toLocaleString()} brokered)`}
          </DetailValue>
        </Detail>
      )}
      {session.llmUsage && (
        <Detail>
          <DetailLabel>Estimated cost</DetailLabel>
          <DetailValue>
            <SessionLlmCostDetail usage={session.llmUsage} />
          </DetailValue>
        </Detail>
      )}
      <MetadataDetail session={session} />
    </Grid>
  );
};

const useHeaderActions = (
  projectId: string,
  session: TAgentVaultSession | undefined,
  onEdit: () => void,
  onRevoke: (session: TAgentVaultSession) => void
) => {
  const canActOn = useCanActOnSession(projectId);
  if (!session) return undefined;
  const canEdit = canEditSession(session) && canActOn(session, "edit");
  const canRevoke =
    session.status === AgentVaultSessionStatus.Active && canActOn(session, "revoke");
  if (!canEdit && !canRevoke) return undefined;
  return (
    <>
      {canEdit && (
        <Button variant="outline" icon="pencil" onClick={onEdit}>
          Edit
        </Button>
      )}
      {canRevoke && (
        <Button variant="outline" icon="x" onClick={() => onRevoke(session)}>
          Revoke session
        </Button>
      )}
    </>
  );
};

export const SessionDetailsSheet = ({
  orgId,
  projectId,
  sessionId,
  loaded,
  focusLabel,
  onClose,
  onRevoke
}: {
  orgId: string;
  projectId: string;
  sessionId: string | undefined;
  loaded: TAgentVaultSession | undefined;
  focusLabel: boolean;
  onClose: () => void;
  onRevoke: (session: TAgentVaultSession) => void;
}) => {
  const { data: fetched, isPending } = useV4Adapter("agentVault").useSession(
    orgId,
    projectId,
    sessionId
  );
  const session = fetched ?? loaded;
  const [editing, setEditing] = useState(false);
  const [openedFor, setOpenedFor] = useState(sessionId);
  if (openedFor !== sessionId) {
    setOpenedFor(sessionId);
    setEditing(Boolean(sessionId) && focusLabel);
  }
  const actions = useHeaderActions(projectId, session, () => setEditing(true), onRevoke);
  const status = session && SESSION_STATUS[session.status];
  const app = session ? appOf(session) : null;

  return (
    <Sheet open={Boolean(sessionId)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent size="workspace" onOpenAutoFocus={(event) => event.preventDefault()}>
        <SheetHeader actions={actions}>
          <SheetTitle>{session?.label ?? (app ? mcpAppLabel(app) : "Session")}</SheetTitle>
          {status && (
            <SheetDescription asChild>
              <StatusText tone={status.tone} icon={status.icon} size="sm">
                {status.label}
              </StatusText>
            </SheetDescription>
          )}
        </SheetHeader>
        <SheetBody style={{ display: "flex", flexDirection: "column" }}>
          {session && (
            <Stack gap={24} style={{ flex: 1 }}>
              <SessionStrip orgId={orgId} projectId={projectId} session={session} />
              <SessionLogsPanel
                key={session.id}
                orgId={orgId}
                projectId={projectId}
                session={session}
              />
            </Stack>
          )}
          {!session && isPending && <Loader label="Loading session" />}
          {!session && !isPending && (
            <EmptyState
              size="sm"
              media="bare"
              icon="search"
              title="Session not found"
              description="This session doesn't exist, or you don't have access to it."
            />
          )}
        </SheetBody>
        {editing && session && (
          <EditSessionDialog
            orgId={orgId}
            projectId={projectId}
            session={session}
            onClose={() => setEditing(false)}
          />
        )}
      </SheetContent>
    </Sheet>
  );
};
