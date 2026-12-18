import { useState } from "react";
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
import { Button } from "@infisical/cipher/ui/button";
import {
  type DataTableColumn,
  type DataTableRowActions,
  DataTable
} from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { RowLink } from "@infisical/cipher/ui/row-link";
import { Heading, Meta, SmallText } from "@infisical/cipher/ui/text";
import { UnlinkIcon } from "lucide-react";

import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";
import { useDebounce } from "@app/hooks/useDebounce";

import { failed, saved, toast } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { AgentVaultDocs } from "./agent-vault-utils";
import type { TListedService } from "./services-table";
import { descriptionLine } from "./shared";

import css from "./resources.module.css";

const bundleRoute = v4Path(
  "/organizations/$orgId/projects/agent-vault/$projectId/access-bundles/$accessBundleId"
);

// The list endpoint's maximum. Past it, the bundles a service is in may show without a description, and a search
// finds the rest to add.
const BUNDLE_LIMIT = 100;

type TBundleRow = {
  id: string;
  name: string;
  description?: string | null;
  memberCount?: number;
};

const membersText = (count?: number) =>
  count === undefined ? "" : `${count} member${count === 1 ? "" : "s"}`;

const bundleMedia = () => <Icon name="package" />;

// The access bundles a service is in, and with canEdit the others it could join, changed in place like its direct
// grants.
export const ServiceBundlesPanel = ({
  orgId,
  projectId,
  service,
  canEdit
}: {
  orgId: string;
  projectId: string;
  service: TListedService;
  canEdit: boolean;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const add = resources.useAddAccessBundleServices(projectId);
  const remove = resources.useRemoveAccessBundleService(projectId);
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [removing, setRemoving] = useState<TBundleRow>();
  const searchParam = debouncedSearch.trim() || undefined;
  const listParams = { orderBy: "name", orderDirection: "asc", limit: BUNDLE_LIMIT } as const;

  // The service carries only its bundles' names, so their descriptions and member counts come from the list.
  const { data: all, isPending: isAllPending } = resources.useAccessBundles(projectId, listParams);
  const {
    data: found,
    isPending: isFoundPending,
    isFetching: isFoundFetching,
    error: foundError
  } = resources.useAccessBundles(
    projectId,
    { ...listParams, search: searchParam },
    { enabled: canEdit }
  );

  const details = new Map((all?.accessBundles ?? []).map((bundle) => [bundle.id, bundle]));
  const refs = service.accessBundles ?? [];
  const inBundle = new Set(refs.map((bundle) => bundle.id));
  const query = searchParam?.toLowerCase();
  const holding: TBundleRow[] = refs
    .map((ref) => {
      const bundle = details.get(ref.id);
      return {
        id: ref.id,
        name: ref.name,
        description: bundle?.description,
        memberCount: bundle?.memberCount
      };
    })
    .filter(
      (bundle) =>
        !query ||
        bundle.name.toLowerCase().includes(query) ||
        Boolean(bundle.description?.toLowerCase().includes(query))
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  const candidates: TBundleRow[] = (found?.accessBundles ?? []).filter(
    (bundle) => !inBundle.has(bundle.id)
  );
  const isTruncated = (found?.totalCount ?? 0) > (found?.accessBundles.length ?? 0);

  const addTo = async (bundle: TBundleRow) => {
    try {
      const { services } = await add.mutateAsync({
        accessBundleId: bundle.id,
        serviceIds: [service.id]
      });
      if (services.length) saved(`Added ${service.name} to ${bundle.name}`);
      else toast({ tone: "neutral", title: `${bundle.name} already has ${service.name}` });
    } catch (error) {
      failed(`Failed to add ${service.name} to ${bundle.name}`, error);
    }
  };

  const bundleColumn = (linked: boolean): DataTableColumn<TBundleRow> => ({
    id: "bundle",
    header: "Access bundle",
    primary: true,
    grow: true,
    text: (bundle) => bundle.name,
    media: bundleMedia,
    render: linked
      ? (bundle) => (
          <span className={css.linkWrap}>
            <RowLink
              link={{
                to: bundleRoute,
                params: { orgId, projectId, accessBundleId: bundle.id },
                search: allResourcesSearch
              }}
            >
              {bundle.name}
            </RowLink>
          </span>
        )
      : undefined,
    secondary: (bundle) => descriptionLine(bundle.description)
  });

  const membersColumn: DataTableColumn<TBundleRow> = {
    id: "members",
    header: "Members",
    width: 112,
    render: (bundle) => <Meta mono={false}>{membersText(bundle.memberCount)}</Meta>
  };

  const removeActions: DataTableRowActions<TBundleRow> = {
    renderMenu: (bundle) => (
      <DropdownMenuItem
        variant="destructive"
        disabledReason={remove.isPending ? "Wait for the service to be removed" : undefined}
        onSelect={() => setRemoving(bundle)}
      >
        <Icon icon={UnlinkIcon} />
        Remove from bundle
      </DropdownMenuItem>
    )
  };

  const addColumn: DataTableColumn<TBundleRow> = {
    id: "add",
    header: "Add to bundle",
    hideHeader: true,
    align: "end",
    render: (bundle) => (
      <Button
        variant="outline"
        size="sm"
        disabledReason={
          (add.isPending && "Wait for the service to be added") ||
          (isFoundFetching && "Loading access bundles") ||
          undefined
        }
        aria-label={`Add ${service.name} to ${bundle.name}`}
        onClick={() => addTo(bundle)}
      >
        Add
      </Button>
    )
  };

  const noResults = searchParam ? (
    <NoResultsState filters={false} onClear={() => setSearch("")} />
  ) : undefined;

  return (
    <>
      <Stack gap={24}>
        <Stack gap={16}>
          <SmallText muted>
            Sessions on these access bundles can use this service.{" "}
            <DocumentationLink href={AgentVaultDocs.accessBundles} subject="access bundles" />
          </SmallText>
          <Input
            icon="search"
            aria-label="Search access bundles"
            placeholder="Search access bundles..."
            value={search}
            maxLength={255}
            onChange={(event) => setSearch(event.target.value)}
          />
        </Stack>
        <Stack gap={8}>
          <Heading level={3} size="subsection">
            In these bundles
          </Heading>
          <DataTable
            ghost={false}
            label={`Access bundles with ${service.name}`}
            rows={holding}
            columns={[bundleColumn(true), membersColumn]}
            getRowId={(bundle) => bundle.id}
            rowLabel={(bundle) => bundle.name}
            loading={Boolean(refs.length) && isAllPending}
            loadingRows={2}
            rowActions={canEdit ? removeActions : undefined}
            empty={
              noResults ?? (
                <EmptyState
                  size="sm"
                  media="bare"
                  icon="package"
                  title="Not in any access bundle"
                />
              )
            }
          />
        </Stack>
        {canEdit && (
          <Stack gap={8}>
            <Heading level={3} size="subsection">
              Other bundles
            </Heading>
            <DataTable
              ghost={false}
              label={`Access bundles without ${service.name}`}
              rows={candidates}
              columns={[bundleColumn(false), membersColumn, addColumn]}
              getRowId={(bundle) => bundle.id}
              rowLabel={(bundle) => bundle.name}
              loading={isFoundPending}
              loadingRows={2}
              empty={
                foundError ? (
                  <EmptyState
                    size="sm"
                    media="bare"
                    icon="alert"
                    title="Couldn't load access bundles"
                  />
                ) : (
                  (noResults ?? (
                    <EmptyState
                      size="sm"
                      media="bare"
                      icon="package"
                      title={
                        all?.totalCount
                          ? "Every access bundle already has this service"
                          : "This project has no access bundles yet"
                      }
                    />
                  ))
                )
              }
              end={
                isTruncated ? (
                  <Meta mono={false}>
                    {`Showing the first ${BUNDLE_LIMIT} access bundles. Search to find another.`}
                  </Meta>
                ) : undefined
              }
            />
          </Stack>
        )}
      </Stack>
      <AlertDialog
        open={Boolean(removing)}
        onOpenChange={(open) => !open && setRemoving(undefined)}
      >
        <AlertDialogContent tone="danger" confirmText="remove">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {`Remove ${service.name} from ${removing?.name ?? ""}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              Sessions on this bundle lose the service at the next proxy poll. It stays in the
              project, and members who can&apos;t reach it another way lose their personal values
              for it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                if (!removing) return;
                try {
                  await remove.mutateAsync({ accessBundleId: removing.id, serviceId: service.id });
                  saved(`Removed ${service.name} from ${removing.name}`);
                } catch (error) {
                  failed(`Failed to remove ${service.name} from ${removing.name}`, error);
                }
                setRemoving(undefined);
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};
