import { type ComponentType, useMemo, useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox, type ComboboxOption } from "@infisical/cipher/ui/combobox";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { Heading, SmallText } from "@infisical/cipher/ui/text";

import { getCertSourceLabel } from "@app/helpers/certificateTable";
import { PKI_SYNC_MAP } from "@app/helpers/pkiSyncs";
import { MAX_CERTIFICATE_ALERT_FILTER_IDS } from "@app/hooks/api/alerts/types";
import { CaStatus, CaType } from "@app/hooks/api/ca/enums";
import { CertStatus } from "@app/hooks/api/certificates/enums";
import type { TCertificate } from "@app/hooks/api/certificates/types";
import { SignerStatus, signerStatusLabels } from "@app/hooks/api/signers/types";

import { errorMessage } from "../../access/toast";
import { providerMedia } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";
import { caStatusLabel } from "../CertificateAuthoritiesPage/shared";
import { certificateName, ExpiryBadge, shortDate } from "../components/certificate";
import {
  ALERT_SUBJECT_DEFINITIONS,
  AlertSubject,
  CERTIFICATE_FILTER_KINDS,
  CertificateAlertScopeKind,
  CertificateFilterKind,
  FILTER_DEFINITIONS,
  getAlertSubject,
  getFilterKinds,
  getFilterName,
  getNoFiltersDescription,
  getSyncApplicationFilterConflict,
  pluralize,
  SOURCE_OPTIONS,
  type TAlertDraft,
  type TAlertForm,
  type TCertificateAlertScope,
  type TFieldErrors
} from "./alert-model";

const MATCHED_PAGE_SIZE = 20;

type TFilterSelectProps = {
  kind: CertificateFilterKind;
  projectId: string;
  scope: TCertificateAlertScope;
  selectedApplicationIds?: string[];
  value: string[];
  conditionNames: Record<string, string>;
  error?: string;
  onChange: (selected: ComboboxOption[]) => void;
  onRemove: () => void;
};

type TFilterSelectFieldProps = Omit<
  TFilterSelectProps,
  "projectId" | "scope" | "selectedApplicationIds"
> & {
  loaded: ComboboxOption[];
  loading?: boolean;
  loadError?: string;
};

const FilterSelectField = ({
  kind,
  loaded,
  loading,
  loadError,
  value,
  conditionNames,
  error,
  onChange,
  onRemove
}: TFilterSelectFieldProps) => {
  const options = [
    ...loaded,
    ...value
      .filter((id) => !loaded.some((option) => option.value === id))
      .map((id) => ({ value: id, label: getFilterName(kind, id, conditionNames) }))
  ];
  const { label, noun } = FILTER_DEFINITIONS[kind];
  const fieldError = error ?? loadError;
  return (
    <Inline gap={8} align="end" wrap={false}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <Field wide label={label} error={fieldError}>
          <Combobox
            multiple
            clearable
            label={label}
            options={options}
            value={value}
            loading={loading}
            invalid={Boolean(fieldError)}
            placeholder={`Select ${noun}s`}
            onChange={(ids) => {
              const selected = new Set(ids);
              onChange(options.filter((option) => selected.has(option.value)));
            }}
          />
        </Field>
      </div>
      <Button type="button" variant="ghost" size="icon-sm" icon="trash" iconOnly onClick={onRemove}>
        {`Remove ${label.toLowerCase()} filter`}
      </Button>
    </Inline>
  );
};

const ApplicationFilterSelect = (props: TFilterSelectProps) => {
  const applications = useV4Adapter("certManagerSettings").useAlertApplications({
    limit: MAX_CERTIFICATE_ALERT_FILTER_IDS
  });
  const loaded = useMemo(
    () =>
      (applications.data?.applications ?? []).map(({ id, name }) => ({ value: id, label: name })),
    [applications.data]
  );
  const loadError = applications.error ? errorMessage(applications.error) : undefined;
  return (
    <FilterSelectField
      {...props}
      loaded={loaded}
      loading={applications.isPending}
      loadError={loadError}
    />
  );
};

const ProfileFilterSelect = (props: TFilterSelectProps) => {
  const profiles = useV4Adapter("certificates").useCertificateProfiles({
    limit: MAX_CERTIFICATE_ALERT_FILTER_IDS
  });
  const loaded = useMemo(
    () =>
      (profiles.data?.certificateProfiles ?? []).map(({ id, slug }) => ({
        value: id,
        label: slug
      })),
    [profiles.data]
  );
  const loadError = profiles.error ? errorMessage(profiles.error) : undefined;
  return (
    <FilterSelectField
      {...props}
      loaded={loaded}
      loading={profiles.isPending}
      loadError={loadError}
    />
  );
};

const SourceFilterSelect = (props: TFilterSelectProps) => (
  <FilterSelectField {...props} loaded={SOURCE_OPTIONS} />
);

const SignerFilterSelect = (props: TFilterSelectProps) => {
  const signers = useV4Adapter("certificates").useSigners({
    projectId: props.projectId,
    limit: MAX_CERTIFICATE_ALERT_FILTER_IDS
  });
  const loaded = useMemo(
    () =>
      (signers.data?.signers ?? []).map(({ id, name, status }) => ({
        value: id,
        label: name,
        meta: status !== SignerStatus.Active ? signerStatusLabels[status] : undefined
      })),
    [signers.data]
  );
  const loadError = signers.error ? errorMessage(signers.error) : undefined;
  return (
    <FilterSelectField
      {...props}
      loaded={loaded}
      loading={signers.isPending}
      loadError={loadError}
    />
  );
};

const CaFilterSelect = (props: TFilterSelectProps) => {
  const cas = useV4Adapter("certificateAuthorities").useCasByType(CaType.INTERNAL);
  const loaded = useMemo(
    () =>
      (cas.data ?? []).map(({ id, name, status }) => ({
        value: id,
        label: name,
        meta: status !== CaStatus.ACTIVE ? caStatusLabel(status) : undefined
      })),
    [cas.data]
  );
  const loadError = cas.error ? errorMessage(cas.error) : undefined;
  return (
    <FilterSelectField {...props} loaded={loaded} loading={cas.isPending} loadError={loadError} />
  );
};

const SyncFilterSelect = (props: TFilterSelectProps) => {
  const applicationId =
    props.scope.kind === CertificateAlertScopeKind.Application
      ? props.scope.applicationId
      : undefined;
  const syncs = useV4Adapter("pkiSyncs").useSyncs(props.projectId, {
    applicationId,
    refetchInterval: false
  });
  const selectedAppIds = applicationId ? undefined : props.selectedApplicationIds;
  const loaded = useMemo(() => {
    const allowedApps = selectedAppIds?.length
      ? new Set(selectedAppIds.map((id) => id.toLowerCase()))
      : null;
    return (syncs.data ?? [])
      .filter(
        (sync) =>
          !allowedApps || (sync.applicationId && allowedApps.has(sync.applicationId.toLowerCase()))
      )
      .map(({ id, name, destination }) => ({
        value: id,
        label: name,
        meta: PKI_SYNC_MAP[destination]?.name,
        media: providerMedia("pki-sync", destination)
      }));
  }, [syncs.data, selectedAppIds]);
  const conflictError = getSyncApplicationFilterConflict(syncs.data, selectedAppIds, props.value);
  const loadError = syncs.error ? errorMessage(syncs.error) : undefined;
  return (
    <FilterSelectField
      {...props}
      loaded={loaded}
      loading={syncs.isPending}
      error={props.error ?? conflictError}
      loadError={loadError}
    />
  );
};

const FILTER_SELECT_BY_KIND: Record<CertificateFilterKind, ComponentType<TFilterSelectProps>> = {
  [CertificateFilterKind.Applications]: ApplicationFilterSelect,
  [CertificateFilterKind.Profiles]: ProfileFilterSelect,
  [CertificateFilterKind.Sources]: SourceFilterSelect,
  [CertificateFilterKind.Signers]: SignerFilterSelect,
  [CertificateFilterKind.CertificateAuthorities]: CaFilterSelect,
  [CertificateFilterKind.CertificateSyncs]: SyncFilterSelect
};

const FilterSelect = (props: TFilterSelectProps) => {
  const Component = FILTER_SELECT_BY_KIND[props.kind];
  return <Component {...props} />;
};

type TCertificateFilters = Pick<
  TAlertForm,
  | CertificateFilterKind.Applications
  | CertificateFilterKind.Profiles
  | CertificateFilterKind.Sources
>;

const previewColumns: DataTableColumn<TCertificate>[] = [
  {
    id: "name",
    header: "Certificate",
    primary: true,
    grow: true,
    render: (cert) => certificateName(cert)
  },
  { id: "source", header: "Source", render: (cert) => getCertSourceLabel(cert.source ?? null) },
  {
    id: "expires",
    header: "Expires",
    render: (cert) => (
      <Inline gap={8} align="center" wrap={false}>
        <span>{shortDate(cert.notAfter)}</span>
        <ExpiryBadge cert={cert} />
      </Inline>
    )
  }
];

const MatchedCertificatesPreview = ({
  filters,
  projectId
}: {
  filters: TCertificateFilters;
  projectId: string;
}) => {
  const previewFilters = {
    applicationIds: filters.applicationIds?.length ? filters.applicationIds : undefined,
    profileIds: filters.profileIds?.length ? filters.profileIds : undefined,
    sources: filters.sources?.length ? filters.sources : undefined
  };
  const previewKey = JSON.stringify(previewFilters);
  const [paging, setPaging] = useState({ key: previewKey, page: 1 });
  const page = paging.key === previewKey ? paging.page : 1;
  const preview = useV4Adapter("certificates").useCertificates({
    projectId,
    offset: (page - 1) * MATCHED_PAGE_SIZE,
    limit: MATCHED_PAGE_SIZE,
    status: CertStatus.ACTIVE,
    applicationIds: previewFilters.applicationIds,
    profileIds: previewFilters.profileIds,
    source: previewFilters.sources
  });
  const matchedCount = preview.data?.totalCount ?? 0;
  const isFiltered = CERTIFICATE_FILTER_KINDS.some((kind) => previewFilters[kind] !== undefined);
  const hasUnfinishedFilter = CERTIFICATE_FILTER_KINDS.some((kind) => filters[kind]?.length === 0);
  const certificatesLabel = pluralize(matchedCount, "active certificate");

  let summary = "Loading the certificates this alert covers.";
  if (preview.error) summary = "The matched certificates couldn't be loaded.";
  else if (hasUnfinishedFilter)
    summary = "Select at least one value in each filter, or remove it, to update the preview.";
  else if (preview.data)
    summary = isFiltered
      ? `${certificatesLabel} ${matchedCount === 1 ? "matches" : "match"} these filters.`
      : `This alert covers ${matchedCount > 1 ? "all " : ""}${certificatesLabel}.`;

  const showRows = !preview.error && !hasUnfinishedFilter;
  let empty = isFiltered
    ? {
        title: "No certificates match",
        description: "No active certificate matches these filters yet."
      }
    : { title: "No active certificates", description: "There are no active certificates yet." };
  if (hasUnfinishedFilter)
    empty = {
      title: "Finish the filter",
      description: "Select at least one value in each filter, or remove it."
    };

  return (
    <Stack gap={12}>
      <Stack gap={4}>
        <Heading level={4} size="subsection">
          Matched certificates
        </Heading>
        <SmallText muted>{summary}</SmallText>
      </Stack>
      {preview.error ? (
        <EmptyState
          size="sm"
          icon="alert"
          title="Certificates couldn't be loaded"
          description="Reload the page to try again."
        />
      ) : (
        <DataTable
          ghost={false}
          label="Matched certificates"
          rows={showRows ? (preview.data?.certificates ?? []) : []}
          columns={previewColumns}
          getRowId={(cert) => cert.id}
          rowLabel={certificateName}
          loading={showRows && preview.isPending}
          loadingRows={3}
          empty={
            <EmptyState size="sm" icon="cert" title={empty.title} description={empty.description} />
          }
          pagination={
            showRows && matchedCount > MATCHED_PAGE_SIZE ? (
              <Pagination
                variant="compact"
                page={page}
                total={matchedCount}
                pageSize={MATCHED_PAGE_SIZE}
                onPageChange={(next) => setPaging({ key: previewKey, page: next })}
              />
            ) : undefined
          }
        />
      )}
    </Stack>
  );
};

export const FiltersStep = ({
  projectId,
  scope,
  draft,
  errors,
  onChange
}: {
  projectId: string;
  scope: TCertificateAlertScope;
  draft: TAlertDraft;
  errors: TFieldErrors;
  onChange: (patch: Partial<TAlertDraft>) => void;
}) => {
  const {
    eventType,
    applicationIds,
    profileIds,
    sources,
    signerIds,
    caIds,
    syncIds,
    conditionNames
  } = draft;
  const filters = { applicationIds, profileIds, sources, signerIds, caIds, syncIds };
  const subject = getAlertSubject(eventType);
  const filterKinds = getFilterKinds(eventType, scope);
  const presentKinds = filterKinds.filter((kind) => filters[kind] !== undefined);
  const addableKinds = filterKinds.filter((kind) => filters[kind] === undefined);

  return (
    <Stack gap={24}>
      <Stack gap={12}>
        <SmallText muted>{ALERT_SUBJECT_DEFINITIONS[subject].filtersHint}</SmallText>
        {presentKinds.length > 0 ? (
          presentKinds.map((kind) => (
            <FilterSelect
              key={kind}
              kind={kind}
              projectId={projectId}
              scope={scope}
              selectedApplicationIds={applicationIds}
              value={filters[kind] ?? []}
              conditionNames={conditionNames}
              error={errors[kind]}
              onRemove={() => onChange({ [kind]: undefined })}
              onChange={(selected) =>
                onChange({
                  [kind]: selected.map(({ value }) => value) as TAlertForm[typeof kind],
                  ...(kind !== CertificateFilterKind.Sources && {
                    conditionNames: {
                      ...conditionNames,
                      ...Object.fromEntries(selected.map(({ value, label }) => [value, label]))
                    }
                  })
                })
              }
            />
          ))
        ) : (
          <EmptyState
            size="sm"
            icon="search"
            title="No filters"
            description={`${getNoFiltersDescription(eventType, scope)} Add a filter to narrow it.`}
          />
        )}
        {addableKinds.length > 0 && (
          <div>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="outline" size="sm" icon="plus" layout="trigger">
                  Add filter
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {addableKinds.map((kind) => (
                  <DropdownMenuItem
                    key={kind}
                    description={FILTER_DEFINITIONS[kind].hint}
                    onSelect={() => onChange({ [kind]: [] })}
                  >
                    {FILTER_DEFINITIONS[kind].label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </Stack>
      {subject === AlertSubject.Certificates && (
        <MatchedCertificatesPreview filters={filters} projectId={projectId} />
      )}
    </Stack>
  );
};
