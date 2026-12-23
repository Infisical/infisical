import { type MouseEvent, useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Switch } from "@infisical/cipher/ui/switch";
import { Heading, SmallText } from "@infisical/cipher/ui/text";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";

import {
  CertificateApplicationAlertEventType,
  type TAlert,
  type TCertificateAlertEventType
} from "@app/hooks/api/alerts/types";
import { toChannelInput } from "@app/hooks/api/alerts/utils";
import { pkiSyncKeys } from "@app/hooks/api/pkiSyncs/queries";

import { readableFailure, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { ChannelsStep, ChannelTypeLabel } from "./alert-channels";
import { FiltersStep } from "./alert-filters";
import {
  ALERT_EVENT_LABELS,
  ALERT_SUBJECT_DEFINITIONS,
  alertFormSchema,
  CERTIFICATE_MANAGER_SCOPE,
  CertificateAlertScopeKind,
  CertificateFilterKind,
  DETAILS_FIELDS,
  describeChannel,
  emptyAlertForm,
  FILTER_DEFINITIONS,
  formatAlertBefore,
  getAlertEventDescription,
  getAlertResourceId,
  getAlertResourceType,
  getAlertSubject,
  getFilterKinds,
  getFilterName,
  getNoFiltersDescription,
  getScopeEventGroups,
  getScopeEventTypes,
  getSyncApplicationFilterConflict,
  isExpiryEventType,
  type TAlertDraft,
  type TAlertForm,
  type TCertificateAlertScope,
  type TFieldErrors,
  type TMemberEmails,
  toAlertDraft,
  toAlertForm,
  toApiEventType,
  toCondition,
  toFieldErrors,
  validateChannels,
  withoutErrors
} from "./alert-model";

export const FilterValue = ({
  kind,
  id,
  name,
  linked,
  fromApplication
}: {
  kind: CertificateFilterKind;
  id: string;
  name?: string;
  linked: boolean;
  fromApplication?: string;
}) => {
  const { orgId } = useParams({ from: "/organizations/$orgId" });
  const label = getFilterName(kind, id, name ? { [id]: name } : {});
  const stop = (event: MouseEvent) => event.stopPropagation();
  let link;
  if (linked && name && kind === CertificateFilterKind.Applications)
    link = (
      <Link
        to={v4Path("/organizations/$orgId/cert-manager/applications/$applicationName")}
        params={{ orgId, applicationName: name }}
        onClick={stop}
      >
        <span className="truncate">{label}</span>
      </Link>
    );
  else if (linked && name && kind === CertificateFilterKind.Profiles)
    link = (
      <Link
        to={v4Path("/organizations/$orgId/cert-manager/certificate-profiles/$profileId")}
        params={{ orgId, profileId: id }}
        onClick={stop}
      >
        <span className="truncate">{label}</span>
      </Link>
    );
  else if (linked && name && kind === CertificateFilterKind.Signers)
    link = (
      <Link
        to={v4Path("/organizations/$orgId/cert-manager/code-signing/$signerId")}
        params={{ orgId, signerId: id }}
        onClick={stop}
      >
        <span className="truncate">{label}</span>
      </Link>
    );
  else if (linked && name && kind === CertificateFilterKind.CertificateAuthorities)
    link = (
      <Link
        to={v4Path("/organizations/$orgId/cert-manager/ca/$caId")}
        params={{ orgId, caId: id }}
        onClick={stop}
      >
        <span className="truncate">{label}</span>
      </Link>
    );
  else if (linked && name && kind === CertificateFilterKind.CertificateSyncs)
    link = (
      <Link
        to={v4Path("/organizations/$orgId/cert-manager/integrations/$syncId")}
        params={{ orgId, syncId: id }}
        search={fromApplication ? { fromApplication } : undefined}
        onClick={stop}
      >
        <span className="truncate">{label}</span>
      </Link>
    );
  if (!link)
    return (
      <Badge tone="soft" title={label} style={{ minWidth: 0, flexShrink: 1 }}>
        <span className="truncate">{label}</span>
      </Badge>
    );
  return (
    <Badge tone="outline" asChild title={label} style={{ minWidth: 0, flexShrink: 1 }}>
      {link}
    </Badge>
  );
};

const OnOff = ({ on, labels = ["Enabled", "Disabled"] }: { on: boolean; labels?: string[] }) => (
  <Badge tone={on ? "ok" : "outline"}>{on ? labels[0] : labels[1]}</Badge>
);

export const AlertReview = ({
  values,
  members,
  scope = CERTIFICATE_MANAGER_SCOPE,
  linkFilters = false
}: {
  values: TAlertForm;
  members: TMemberEmails;
  scope?: TCertificateAlertScope;
  linkFilters?: boolean;
}) => {
  const isExpiry = isExpiryEventType(values.eventType);
  const filterKinds = getFilterKinds(values.eventType, scope);
  const hasFilters = filterKinds.some((kind) => values[kind]?.length);
  return (
    <Stack gap={24}>
      <Stack gap={8}>
        <Heading level={4} size="subsection">
          Details
        </Heading>
        <DataList
          variant="props"
          items={[
            ["Name", values.name],
            ["Alert type", ALERT_EVENT_LABELS[values.eventType]],
            ["Status", <OnOff key="status" on={values.enabled} />],
            ...(isExpiry
              ? ([
                  ["Alert before", formatAlertBefore(values.alertBefore)],
                  [
                    "Repeat daily",
                    <OnOff key="daily" on={values.dailyReminder} labels={["On", "Off"]} />
                  ]
                ] as const)
              : []),
            ...(values.description ? ([["Description", values.description]] as const) : [])
          ]}
        />
      </Stack>
      {filterKinds.length > 0 && (
        <Stack gap={8}>
          <Heading level={4} size="subsection">
            {ALERT_SUBJECT_DEFINITIONS[getAlertSubject(values.eventType)].filtersHeading}
          </Heading>
          {hasFilters ? (
            <DataList
              variant="props"
              items={filterKinds.map((kind) => {
                const ids = values[kind] ?? [];
                return [
                  FILTER_DEFINITIONS[kind].label,
                  ids.length ? (
                    <Inline key={kind} gap={4} wrap>
                      {ids.map((id) => (
                        <FilterValue
                          key={id}
                          kind={kind}
                          id={id}
                          name={values.conditionNames[id]}
                          linked={linkFilters}
                          fromApplication={
                            scope.kind === CertificateAlertScopeKind.Application
                              ? scope.applicationName
                              : undefined
                          }
                        />
                      ))}
                    </Inline>
                  ) : (
                    FILTER_DEFINITIONS[kind].allLabel
                  )
                ] as const;
              })}
            />
          ) : (
            <SmallText muted>{getNoFiltersDescription(values.eventType, scope)}</SmallText>
          )}
        </Stack>
      )}
      <Stack gap={8}>
        <Heading level={4} size="subsection">
          Notification channels
        </Heading>
        <DataList
          variant="props"
          items={values.channels.map(
            (channel) =>
              [
                <ChannelTypeLabel key="type" channelType={channel.channelType} />,
                <Inline key={channel.name} gap={8} align="center" justify="between" wrap={false}>
                  <span
                    style={{
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis"
                    }}
                  >
                    {describeChannel(channel, members)}
                  </span>
                  <OnOff on={channel.enabled} />
                </Inline>
              ] as const
          )}
        />
      </Stack>
    </Stack>
  );
};

const DetailsStep = ({
  scope,
  isEditing,
  draft,
  errors,
  onChange
}: {
  scope: TCertificateAlertScope;
  isEditing: boolean;
  draft: TAlertDraft;
  errors: TFieldErrors;
  onChange: (patch: Partial<TAlertDraft>) => void;
}) => {
  const { eventType, dailyReminder } = draft;
  return (
    <Stack gap={16}>
      <Field wide label="Alert type" description={getAlertEventDescription(scope, eventType)}>
        <Combobox
          label="Alert type"
          value={eventType}
          disabledReason={isEditing ? "The alert type can't be changed after creation" : undefined}
          options={getScopeEventGroups(scope).flatMap((group) =>
            group.events.map((event) => ({
              value: event,
              label: ALERT_EVENT_LABELS[event],
              group: group.label
            }))
          )}
          onChange={(value) => {
            const next = value as TCertificateAlertEventType;
            const nextKinds = new Set(getFilterKinds(next, scope));
            onChange({
              eventType: next,
              ...Object.fromEntries(
                Object.values(CertificateFilterKind)
                  .filter((kind) => !nextKinds.has(kind))
                  .map((kind) => [kind, undefined])
              )
            });
          }}
        />
      </Field>
      <Field wide label="Name" error={errors.name}>
        <Input
          value={draft.name}
          onChange={(event) => onChange({ name: event.target.value })}
          placeholder="tls-expiry-alert"
          invalid={Boolean(errors.name)}
          autoComplete="off"
        />
      </Field>
      <Field
        wide
        label="Description"
        optional
        description="Included in every notification this alert sends."
        error={errors.description}
      >
        <Textarea
          value={draft.description}
          onChange={(event) => onChange({ description: event.target.value })}
          rows={3}
          aria-invalid={Boolean(errors.description) || undefined}
        />
      </Field>
      {isExpiryEventType(eventType) && (
        <>
          <Field
            wide
            label="Alert before"
            description="A number and a unit: d for days, w for weeks, m for months or y for years."
            error={errors.alertBefore}
          >
            <Input
              value={draft.alertBefore}
              onChange={(event) => onChange({ alertBefore: event.target.value })}
              mono
              placeholder="30d"
              invalid={Boolean(errors.alertBefore)}
              autoComplete="off"
            />
          </Field>
          <Switch
            layout="row"
            label="Repeat daily until expiry"
            description="Sends a reminder every day from the alert threshold until the certificate expires."
            checked={dailyReminder}
            onCheckedChange={(checked) => onChange({ dailyReminder: checked })}
          />
        </>
      )}
    </Stack>
  );
};

type WizardProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  alert?: TAlert;
  projectId: string;
  members: TMemberEmails;
  hasEnterprise: boolean;
  scope?: TCertificateAlertScope;
};

export const AlertWizard = ({
  open,
  onOpenChange,
  alert,
  projectId,
  members,
  hasEnterprise,
  scope = CERTIFICATE_MANAGER_SCOPE
}: WizardProps) => {
  const queryClient = useQueryClient();
  const settings = useV4Adapter("certManagerSettings");
  const createAlert = settings.useCreateAlert();
  const updateAlert = settings.useUpdateAlert();
  const [initial] = useState(() =>
    toAlertDraft(alert ? toAlertForm(alert, members) : emptyAlertForm(getScopeEventTypes(scope)[0]))
  );
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<TFieldErrors>({});
  const [channelErrors, setChannelErrors] = useState<TFieldErrors>({});
  const completed = useRef(false);
  const guard = useDiscardChangesGuard({
    isDirty: JSON.stringify(draft) !== JSON.stringify(initial),
    onDiscard: () => onOpenChange(false)
  });
  const { eventType } = draft;
  const isCmSyncAlert =
    scope.kind === CertificateAlertScopeKind.CertificateManager &&
    eventType === CertificateApplicationAlertEventType.SyncFailed;
  const needsSyncCheck =
    isCmSyncAlert && Boolean(draft.applicationIds?.length) && Boolean(draft.syncIds?.length);
  const cmSyncs = useV4Adapter("pkiSyncs").useSyncs(projectId, {
    enabled: open && needsSyncCheck,
    refetchInterval: false
  });
  const subject = ALERT_SUBJECT_DEFINITIONS[getAlertSubject(eventType)];
  const resource = {
    resourceType: getAlertResourceType(scope, eventType),
    resourceId: getAlertResourceId(scope)
  };

  const update = (patch: Partial<TAlertDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setErrors((current) => {
      let next = Object.keys(patch).reduce((acc, key) => withoutErrors(acc, key), current);
      if (CertificateFilterKind.Applications in patch) {
        next = withoutErrors(next, CertificateFilterKind.CertificateSyncs);
      }
      return next;
    });
  };

  const validateFields = (keys: string[]) => {
    const result = alertFormSchema.safeParse(draft);
    const next = toFieldErrors(result.success ? undefined : result.error, ([key]) =>
      keys.includes(String(key))
    );
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const getSyncFilterBlockError = () => {
    if (!needsSyncCheck) return undefined;
    if (cmSyncs.isPending) return "Loading certificate syncs...";
    if (cmSyncs.error) return "Could not verify certificate sync filters. Try again.";
    return getSyncApplicationFilterConflict(cmSyncs.data, draft.applicationIds, draft.syncIds);
  };

  const retrySyncCheck = () => {
    if (needsSyncCheck && cmSyncs.error) {
      queryClient.invalidateQueries({ queryKey: pkiSyncKeys.list(projectId) });
    }
  };

  const validateFilterStep = () => {
    const ok = validateFields(Object.values(CertificateFilterKind));
    if (!ok) return false;
    retrySyncCheck();
    const conflict = getSyncFilterBlockError();
    if (conflict && (cmSyncs.isPending || cmSyncs.error)) return { message: conflict };
    if (conflict) {
      setErrors((current) => ({ ...current, [CertificateFilterKind.CertificateSyncs]: conflict }));
      return false;
    }
    return true;
  };

  const onComplete = async () => {
    const parsed = alertFormSchema.safeParse(draft);
    retrySyncCheck();
    const conflict = getSyncFilterBlockError();
    if (!parsed.success || conflict) {
      throw new Error(conflict ?? "Fix the highlighted fields, then try again.");
    }
    const { data } = parsed;
    const channels = data.channels.map(toChannelInput);
    const condition = toCondition(scope, data);
    if (alert) {
      await updateAlert
        .mutateAsync({
          alertId: alert.id,
          name: data.name,
          description: data.description || null,
          enabled: data.enabled,
          condition,
          channels
        })
        .catch(readableFailure("Could not update the alert."));
      saved(`Alert "${data.name}" updated`);
    } else {
      await createAlert
        .mutateAsync({
          name: data.name,
          description: data.description || undefined,
          resourceType: getAlertResourceType(scope, data.eventType),
          resourceId: getAlertResourceId(scope),
          eventType: toApiEventType(scope, data.eventType),
          condition,
          enabled: data.enabled,
          projectId,
          channels
        })
        .catch(readableFailure("Could not create the alert."));
      saved(`Alert "${data.name}" created`);
    }
    completed.current = true;
  };

  return (
    <>
      <MultiStep
        variant="sheet"
        completeVariant="accent"
        size="lg"
        open={open}
        onOpenChange={(next) => {
          if (next || completed.current) {
            onOpenChange(next);
            return;
          }
          guard.requestDiscard();
        }}
        title={alert ? "Edit alert" : "Create alert"}
        completeLabel={alert ? "Save alert" : "Create alert"}
        onComplete={onComplete}
        steps={[
          {
            title: "Details",
            summary: ALERT_EVENT_LABELS[eventType],
            validate: () => validateFields(DETAILS_FIELDS),
            content: (
              <DetailsStep
                scope={scope}
                isEditing={Boolean(alert)}
                draft={draft}
                errors={errors}
                onChange={update}
              />
            )
          },
          ...(getFilterKinds(eventType, scope).length > 0
            ? [
                {
                  title: "Filters",
                  heading: subject.filtersHeading,
                  description: subject.filtersDescription,
                  validate: validateFilterStep,
                  content: (
                    <FiltersStep
                      projectId={projectId}
                      scope={scope}
                      draft={draft}
                      errors={errors}
                      onChange={update}
                    />
                  )
                }
              ]
            : []),
          {
            title: "Channels",
            heading: "Notification channels",
            description: "Add at least one destination for this alert.",
            validate: () => {
              if (!draft.channels.length) return { message: "Add at least one channel." };
              const next = validateChannels(draft.channels);
              setChannelErrors(next);
              return Object.keys(next).length === 0;
            },
            content: (
              <ChannelsStep
                channels={draft.channels}
                errors={channelErrors}
                onChange={(channels) => setDraft((current) => ({ ...current, channels }))}
                onErrorsChange={setChannelErrors}
                projectId={projectId}
                alertId={alert?.id}
                members={members}
                hasEnterprise={hasEnterprise}
                resource={resource}
                allowsOneEmailToAllRecipients
                alertDescription={draft.description}
              />
            )
          },
          {
            title: "Review",
            content: <AlertReview values={draft} members={members} scope={scope} />
          }
        ]}
      />
      <DiscardChangesAlertDialog
        {...guard.discardDialogProps}
        description="Your unsaved changes to this alert will be lost."
      />
    </>
  );
};

export const AlertDetailsSheet = ({
  alert,
  members,
  scope,
  onClose
}: {
  alert?: TAlert;
  members: TMemberEmails;
  scope?: TCertificateAlertScope;
  onClose: () => void;
}) => (
  <Sheet open={Boolean(alert)} onOpenChange={(next) => !next && onClose()}>
    <SheetContent size="lg">
      <SheetHeader>
        <SheetTitle>{alert?.name ?? "Alert details"}</SheetTitle>
      </SheetHeader>
      <SheetBody>
        {alert && (
          <AlertReview
            values={toAlertForm(alert, members)}
            members={members}
            scope={scope}
            linkFilters
          />
        )}
      </SheetBody>
      <SheetFooter>
        <Button variant="outline" size="sm" onClick={onClose}>
          Close
        </Button>
      </SheetFooter>
    </SheetContent>
  </Sheet>
);
