import { ReactNode, useState } from "react";
import { useFormContext } from "react-hook-form";
import { FilterIcon } from "lucide-react";
import { twMerge } from "tailwind-merge";

import { buildPkiSyncFilterSummary } from "@app/components/pki-syncs/PkiSyncFilterBadges";
import {
  Badge,
  CodeBlock,
  Empty,
  EmptyDescription,
  EmptyMedia,
  Pagination
} from "@app/components/v3";
import { useProject } from "@app/context";
import {
  BOOLEAN_SYNC_OPTION_FIELDS,
  getPaloAltoNetworksProfileLabel,
  getSyncOptionDisplayValue,
  getUnusedExportOptionKeys,
  isPaloAltoNetworksPkiSync,
  KEY_VALUE_SYNC_OPTION_FIELDS,
  PKI_SYNC_MAP,
  VALUE_SYNC_OPTION_FIELDS,
  WINDOWS_CERTIFICATE_STORE_LABELS
} from "@app/helpers/pkiSyncs";
import { useListCertificateProfiles } from "@app/hooks/api/certificateProfiles";
import {
  PkiSync,
  PkiSyncExportFormat,
  usePkiSyncOption,
  usePkiSyncPreviewCertificates
} from "@app/hooks/api/pkiSyncs";
import {
  TPaloAltoNetworksSslTlsProfilePkiSync,
  TPkiSyncFilters,
  TWindowsIisBinding
} from "@app/hooks/api/pkiSyncs/types";

import { buildOrderNameMap, getPkiSyncCertificateCap, hasAnyFilter } from "./pki-sync-filter-fns";
import { PkiSyncMatchedCertificatesTable } from "./PkiSyncMatchedCertificatesTable";
import { TPkiSyncForm } from "./schemas/pki-sync-schema";
import {
  isEmptyIisBindingRow,
  isEmptyPrivateKeyAccessRow
} from "./schemas/windows-certificate-store-pki-sync-destination-schema";

const MATCHED_PAGE_SIZE = 20;

const ReviewFieldLabel = ({
  label,
  children,
  className
}: {
  label: string;
  children?: ReactNode;
  className?: string;
}) => (
  <div className={twMerge("row-span-2 grid min-w-0 grid-rows-subgrid pb-2", className)}>
    <p className="mb-1 text-xs font-medium text-muted">{label}</p>
    {children ? (
      <div className="text-sm wrap-anywhere text-foreground">{children}</div>
    ) : (
      <div className="text-sm text-muted/50 italic">None</div>
    )}
  </div>
);

type TPaloAltoNetworksReviewConfig = Partial<
  TPaloAltoNetworksSslTlsProfilePkiSync["destinationConfig"]
>;

const PaloAltoNetworksReviewFields = ({
  destinationConfig
}: {
  destinationConfig: TPaloAltoNetworksReviewConfig;
}) => (
  <>
    <ReviewFieldLabel label="Device Type">
      {destinationConfig.template ? "Panorama" : "Firewall"}
    </ReviewFieldLabel>
    {destinationConfig.template && (
      <>
        <ReviewFieldLabel label="Template">{destinationConfig.template}</ReviewFieldLabel>
        <ReviewFieldLabel label="Push to Devices">
          <Badge variant={destinationConfig.pushToDevices === false ? "danger" : "success"}>
            {destinationConfig.pushToDevices === false ? "Disabled" : "Enabled"}
          </Badge>
        </ReviewFieldLabel>
      </>
    )}
    {destinationConfig.sslTlsServiceProfileName && (
      <ReviewFieldLabel label="SSL/TLS Service Profile">
        {getPaloAltoNetworksProfileLabel({
          name: destinationConfig.sslTlsServiceProfileName,
          vsys: destinationConfig.sslTlsServiceProfileVsys
        })}
      </ReviewFieldLabel>
    )}
  </>
);

type Props = {
  applicationId?: string;
};

export const PkiSyncReviewFields = ({ applicationId }: Props = {}) => {
  const { watch } = useFormContext<TPkiSyncForm>();
  const { currentProject } = useProject();

  const { data: profileData } = useListCertificateProfiles({
    limit: 100,
    offset: 0,
    applicationId
  });

  const {
    name,
    description,
    connection,
    filters,
    syncOptions,
    destination,
    destinationConfig,
    isAutoSyncEnabled
  } = watch();

  const destinationName = PKI_SYNC_MAP[destination].name;
  const iisBindings = (
    ((syncOptions as { iisBindings?: unknown[] } | undefined)?.iisBindings ??
      []) as TWindowsIisBinding[]
  ).filter((binding) => !isEmptyIisBindingRow(binding));
  const windowsSyncOptions = syncOptions as
    | { allowPrivateKeyExport?: boolean; privateKeyAccess?: { identity?: string }[] }
    | undefined;
  const privateKeyAccounts = (windowsSyncOptions?.privateKeyAccess ?? []).filter(
    (row) => !isEmptyPrivateKeyAccessRow(row)
  );

  const { syncOption } = usePkiSyncOption(destination);
  const acceptsOnlyCertificateOrders =
    getPkiSyncCertificateCap({
      destinationMaxCertificates: syncOption?.maxCertificates,
      syncOptions: { ...(syncOptions as Record<string, unknown> | undefined), iisBindings },
      destinationConfig: destinationConfig as Record<string, unknown> | undefined
    }) !== undefined;

  const [page, setPage] = useState(1);

  const { data: preview, isPending: isPreviewPending } = usePkiSyncPreviewCertificates({
    projectId: currentProject?.id || "",
    applicationId,
    filters: (filters ?? null) as TPkiSyncFilters | null,
    offset: (page - 1) * MATCHED_PAGE_SIZE,
    limit: MATCHED_PAGE_SIZE,
    enabled: Boolean(applicationId) && hasAnyFilter(filters)
  });

  const orderNameById = buildOrderNameMap(preview?.certificates);

  const matchedRows = hasAnyFilter(filters) ? (preview?.certificates ?? []) : [];
  const matchedCount = hasAnyFilter(filters) ? (preview?.totalCount ?? 0) : 0;
  const filterFields = buildPkiSyncFilterSummary({
    filters: (filters ?? null) as TPkiSyncFilters | null,
    profileNameById: new Map(
      (profileData?.certificateProfiles ?? []).map(({ id, slug }) => [id, slug])
    ),
    orderNameById,
    visibleKinds: acceptsOnlyCertificateOrders ? ["certificateOrderIds"] : undefined
  });
  const postSyncCommand =
    syncOptions && "postSyncCommand" in syncOptions ? syncOptions.postSyncCommand : undefined;
  const exportFormat = (syncOptions as { exportFormat?: PkiSyncExportFormat } | undefined)
    ?.exportFormat;
  const inapplicableOptionKeys = getUnusedExportOptionKeys(exportFormat);
  const healthCheckCommand =
    syncOptions && "healthCheckCommand" in syncOptions ? syncOptions.healthCheckCommand : undefined;

  return (
    <div className="mb-4 flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <div className="w-full border-b border-border">
          <span className="text-sm text-muted">Certificates</span>
        </div>
        <div className="w-full">
          <p className="mb-2 text-sm font-medium text-foreground">Filters</p>
          {filterFields ? (
            <div
              className="mb-4 grid gap-x-8"
              style={{ gridTemplateColumns: `repeat(${filterFields.length}, minmax(0, 1fr))` }}
            >
              {filterFields.map(({ label, value }) => (
                <ReviewFieldLabel key={label} label={label}>
                  {value}
                </ReviewFieldLabel>
              ))}
            </div>
          ) : (
            <Empty className="mb-4 border py-8">
              <EmptyMedia variant="icon">
                <FilterIcon />
              </EmptyMedia>
              <EmptyDescription>No filters set. Nothing will be synced.</EmptyDescription>
            </Empty>
          )}
          {hasAnyFilter(filters) && (
            <>
              <p className="mb-2 text-sm font-medium text-foreground">Matched Certificates</p>
              <p className="mb-2 text-xs text-muted">
                {matchedCount} certificate{matchedCount === 1 ? "" : "s"} will be synced.
              </p>
              <PkiSyncMatchedCertificatesTable
                rows={matchedRows}
                isLoading={isPreviewPending}
                emptyTitle="No certificates match"
                emptyDescription="Nothing in this application matches these filters yet."
              />
              {matchedCount > MATCHED_PAGE_SIZE && (
                <Pagination
                  className="mt-2"
                  count={matchedCount}
                  page={page}
                  perPage={MATCHED_PAGE_SIZE}
                  onChangePage={setPage}
                  onChangePerPage={() => {}}
                  perPageList={[MATCHED_PAGE_SIZE]}
                />
              )}
            </>
          )}
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <div className="w-full border-b border-border">
          <span className="text-sm text-muted">Destination</span>
        </div>
        <div className="grid grid-cols-3 gap-x-8">
          <ReviewFieldLabel label="Connection">{connection?.name}</ReviewFieldLabel>
          <ReviewFieldLabel label="Service">{destinationName}</ReviewFieldLabel>
          {destinationConfig && "vaultBaseUrl" in destinationConfig && (
            <ReviewFieldLabel label="Vault URL">{destinationConfig.vaultBaseUrl}</ReviewFieldLabel>
          )}
          {destinationConfig && "host" in destinationConfig && destinationConfig.host && (
            <ReviewFieldLabel label="Target Host">
              {destinationConfig.host}
              {"port" in destinationConfig && destinationConfig.port
                ? `:${destinationConfig.port}`
                : ""}
            </ReviewFieldLabel>
          )}
          {destinationConfig &&
            "sslEnabled" in destinationConfig &&
            destinationConfig.sslEnabled && (
              <ReviewFieldLabel label="WinRM Transport">HTTPS</ReviewFieldLabel>
            )}
          {destinationConfig && "store" in destinationConfig && (
            <ReviewFieldLabel label="Certificate Store">
              {WINDOWS_CERTIFICATE_STORE_LABELS[destinationConfig.store as string]}
            </ReviewFieldLabel>
          )}
          {destination === PkiSync.WindowsCertificateStore && (
            <ReviewFieldLabel label="IIS Bindings" className="col-span-full">
              {iisBindings.map((b) => (
                <div key={`${b.siteName}-${b.ipAddress}-${b.port}-${b.hostname}`}>
                  {b.siteName} {b.ipAddress}:{b.port}
                  {b.hostname ? `:${b.hostname}` : ""}
                  {b.sni ? ", SNI" : ""}
                </div>
              ))}
              {!iisBindings.length && "None, store only"}
            </ReviewFieldLabel>
          )}
          {isPaloAltoNetworksPkiSync(destination) && destinationConfig && (
            <PaloAltoNetworksReviewFields
              destinationConfig={destinationConfig as TPaloAltoNetworksReviewConfig}
            />
          )}
        </div>
      </div>
      <div className="flex flex-col gap-3">
        <div className="w-full border-b border-border">
          <span className="text-sm text-muted">Sync Options</span>
        </div>
        <div className="grid grid-cols-3 gap-x-8">
          <ReviewFieldLabel label="Auto-Sync">
            <Badge variant={isAutoSyncEnabled ? "success" : "danger"}>
              {isAutoSyncEnabled ? "Enabled" : "Disabled"}
            </Badge>
          </ReviewFieldLabel>
          {destination === PkiSync.WindowsCertificateStore && (
            <>
              <ReviewFieldLabel label="Private Key Export">
                {windowsSyncOptions?.allowPrivateKeyExport ? "Allowed" : "Not allowed"}
              </ReviewFieldLabel>
              {privateKeyAccounts.length > 0 && (
                <ReviewFieldLabel label="Private Key Access">
                  <div className="flex flex-wrap gap-1">
                    {privateKeyAccounts.map((account) => (
                      <Badge key={account.identity} variant="neutral" isTruncatable>
                        <span>{account.identity}</span>
                      </Badge>
                    ))}
                  </div>
                </ReviewFieldLabel>
              )}
            </>
          )}
          {BOOLEAN_SYNC_OPTION_FIELDS.map(({ key, label }) => {
            const optionValue = (syncOptions as Record<string, unknown> | undefined)?.[key];
            if (typeof optionValue !== "boolean" || inapplicableOptionKeys.has(key)) return null;
            return (
              <ReviewFieldLabel key={key} label={label}>
                <Badge variant={optionValue ? "success" : "danger"}>
                  {optionValue ? "Enabled" : "Disabled"}
                </Badge>
              </ReviewFieldLabel>
            );
          })}
          {KEY_VALUE_SYNC_OPTION_FIELDS.map(({ key, label }) => {
            const optionValue = (syncOptions as Record<string, unknown> | undefined)?.[key];
            if (!Array.isArray(optionValue) || !optionValue.length) return null;
            const pairs = optionValue as { key: string; value?: string }[];
            return (
              <ReviewFieldLabel key={key} label={label}>
                <div className="flex flex-wrap gap-1">
                  {pairs.map((pair) => (
                    <Badge key={pair.key} variant="neutral" isTruncatable>
                      <span>{pair.value ? `${pair.key}: ${pair.value}` : pair.key}</span>
                    </Badge>
                  ))}
                </div>
              </ReviewFieldLabel>
            );
          })}
          {VALUE_SYNC_OPTION_FIELDS.map(({ key, label }) => {
            if (inapplicableOptionKeys.has(key)) return null;
            const displayValue = getSyncOptionDisplayValue(
              destination,
              key,
              (syncOptions as Record<string, unknown> | undefined)?.[key]
            );
            if (displayValue === null) return null;
            return (
              <ReviewFieldLabel key={key} label={label}>
                <Badge variant="neutral">{displayValue}</Badge>
              </ReviewFieldLabel>
            );
          })}
        </div>
      </div>
      {healthCheckCommand && (
        <div className="flex flex-col gap-3">
          <div className="w-full border-b border-border">
            <span className="text-sm text-muted">Health Check</span>
          </div>
          <CodeBlock value={healthCheckCommand} className="max-h-48 whitespace-pre-wrap" />
        </div>
      )}
      {postSyncCommand && (
        <div className="flex flex-col gap-3">
          <div className="w-full border-b border-border">
            <span className="text-sm text-muted">Post-Sync Command</span>
          </div>
          <CodeBlock value={postSyncCommand} className="max-h-48 whitespace-pre-wrap" />
        </div>
      )}
      <div className="flex flex-col gap-3">
        <div className="w-full border-b border-border">
          <span className="text-sm text-muted">Details</span>
        </div>
        <div className="grid grid-cols-3 gap-x-8">
          <ReviewFieldLabel label="Name">{name}</ReviewFieldLabel>
          <ReviewFieldLabel label="Description">{description}</ReviewFieldLabel>
        </div>
      </div>
    </div>
  );
};
