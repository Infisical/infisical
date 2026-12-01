import { useEffect, useMemo, useState } from "react";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  FilterIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon
} from "lucide-react";

import {
  SecretApprovalPoliciesUpgradeIntent,
  useUpgradeGate
} from "@app/components/license/UpgradeGate";
import {
  AccessRestrictedNotice,
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DocumentationLinkBadge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Pagination,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  type TableSortDirection,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { cn } from "@app/components/v3/utils";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub,
  TProjectPermission,
  useProject,
  useProjectPermission,
  useSubscription
} from "@app/context";
import { ProjectPermissionActions } from "@app/context/ProjectPermissionContext/types";
import {
  getUserTablePreference,
  PreferenceKey,
  setUserTablePreference
} from "@app/helpers/userTablePreferences";
import { usePagination, usePopUp, useResetPageHelper } from "@app/hooks";
import {
  useGetSecretApprovalPolicies,
  useGetWorkspaceUsers,
  useListProjectIdentityMemberships,
  useListWorkspaceGroups
} from "@app/hooks/api";
import { useGetAccessApprovalPolicies } from "@app/hooks/api/accessApproval/queries";
import { OrderByDirection } from "@app/hooks/api/generic/types";
import { PolicyType } from "@app/hooks/api/policies/enums";
import { Project, TAccessApprovalPolicy } from "@app/hooks/api/types";

import { AccessPolicyForm } from "./components/AccessPolicyModal";
import { ApprovalPolicyRow } from "./components/ApprovalPolicyRow";
import { EnvironmentFilterSelect } from "./components/EnvironmentFilterSelect";
import { RemoveApprovalPolicyModal } from "./components/RemoveApprovalPolicyModal";

interface IProps {
  projectId: string;
  openAddPolicy: PolicyType | null;
  onAddPolicyOpened: () => void;
}

enum PolicyOrderBy {
  Name = "name",
  Environment = "environment",
  SecretPath = "secret-path",
  Type = "type"
}

type PolicyFilters = {
  type: null | PolicyType;
  environmentIds: string[];
};

const REQUESTER_IDENTITY_OPTIONS_LIMIT = 1000;

const useApprovalPolicies = (permission: TProjectPermission, currentProject?: Project) => {
  const canReadPolicies = permission.can(
    ProjectPermissionActions.Read,
    ProjectPermissionSub.SecretApproval
  );
  const {
    data: accessPolicies,
    isPending: isAccessPoliciesLoading,
    isError: isAccessPoliciesError,
    isFetching: isAccessPoliciesFetching,
    refetch: refetchAccessPolicies
  } = useGetAccessApprovalPolicies({
    projectSlug: currentProject?.slug as string,
    options: {
      enabled: canReadPolicies && !!currentProject?.slug
    }
  });
  const {
    data: secretPolicies,
    isPending: isSecretPoliciesLoading,
    isError: isSecretPoliciesError,
    isFetching: isSecretPoliciesFetching,
    refetch: refetchSecretPolicies
  } = useGetSecretApprovalPolicies({
    projectId: currentProject?.id as string,
    options: {
      enabled: canReadPolicies && !!currentProject?.id
    }
  });

  // merge data sorted by updatedAt
  const policies = [
    ...(accessPolicies?.map((policy) => ({ ...policy, policyType: PolicyType.AccessPolicy })) ||
      []),
    ...(secretPolicies?.map((policy) => ({ ...policy, policyType: PolicyType.ChangePolicy })) || [])
  ].sort((a, b) => {
    return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
  });

  return {
    policies,
    isLoading: canReadPolicies && (isAccessPoliciesLoading || isSecretPoliciesLoading),
    isError: isAccessPoliciesError || isSecretPoliciesError,
    isRetrying: isAccessPoliciesFetching || isSecretPoliciesFetching,
    refetchAccessPolicies,
    refetchSecretPolicies
  };
};

export const ApprovalPolicyList = ({ projectId, openAddPolicy, onAddPolicyOpened }: IProps) => {
  const [initialPolicyType, setInitialPolicyType] = useState<PolicyType>();
  const { handlePopUpToggle, handlePopUpOpen, popUp } = usePopUp([
    "policyForm",
    "deletePolicy"
  ] as const);
  const { permission } = useProjectPermission();
  const { subscription } = useSubscription();
  const { currentProject } = useProject();
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();

  useEffect(() => {
    if (!openAddPolicy) return;

    if (subscription && !subscription.secretApproval) {
      openUpgradeGate({
        intent: SecretApprovalPoliciesUpgradeIntent,
        paywallKey: "secret-manager.approval-policy-list"
      });
    } else {
      setInitialPolicyType(openAddPolicy);
      handlePopUpOpen("policyForm");
    }
    onAddPolicyOpened();
  }, [openAddPolicy, subscription, handlePopUpOpen, openUpgradeGate, onAddPolicyOpened]);

  const canReadPolicies = permission.can(
    ProjectPermissionActions.Read,
    ProjectPermissionSub.SecretApproval
  );
  const canCreatePolicies = permission.can(
    ProjectPermissionActions.Create,
    ProjectPermissionSub.SecretApproval
  );
  const canEditPolicies = permission.can(
    ProjectPermissionActions.Edit,
    ProjectPermissionSub.SecretApproval
  );
  const canDeletePolicies = permission.can(
    ProjectPermissionActions.Delete,
    ProjectPermissionSub.SecretApproval
  );

  const canReadMembers = permission.can(
    ProjectPermissionMemberActions.Read,
    ProjectPermissionSub.Member
  );
  const canReadGroups = permission.can(ProjectPermissionActions.Read, ProjectPermissionSub.Groups);

  const {
    data: members,
    isError: isMembersError,
    isFetching: isMembersFetching,
    refetch: refetchMembers
  } = useGetWorkspaceUsers(projectId, true, undefined, {
    enabled: canReadMembers && Boolean(projectId)
  });
  const {
    data: groups,
    isError: isGroupsError,
    isFetching: isGroupsFetching,
    refetch: refetchGroups
  } = useListWorkspaceGroups(currentProject?.id || "", undefined, {
    enabled: canReadGroups && Boolean(currentProject?.id)
  });
  const canReadIdentities = permission.can(
    ProjectPermissionIdentityActions.Read,
    ProjectPermissionSub.Identity
  );
  const { data: identityMemberships } = useListProjectIdentityMemberships(
    { projectId, limit: REQUESTER_IDENTITY_OPTIONS_LIMIT },
    { enabled: canReadIdentities && Boolean(projectId) && popUp.policyForm.isOpen }
  );

  const {
    policies,
    isLoading: isPoliciesLoading,
    isError: isPoliciesError,
    isRetrying: isPoliciesRetrying,
    refetchAccessPolicies,
    refetchSecretPolicies
  } = useApprovalPolicies(permission, currentProject);

  const isApproverOptionsError =
    (canReadMembers && isMembersError) || (canReadGroups && isGroupsError);
  const isApproverOptionsRetrying =
    (canReadMembers && isMembersFetching) || (canReadGroups && isGroupsFetching);
  const addPolicyDisabledReason = canCreatePolicies ? undefined : "Access restricted";

  const [filters, setFilters] = useState<PolicyFilters>({
    type: null,
    environmentIds: []
  });

  const {
    search,
    setSearch,
    setPage,
    page,
    perPage,
    setPerPage,
    offset,
    orderDirection,
    orderBy,
    setOrderBy,
    setOrderDirection
  } = usePagination<PolicyOrderBy>(PolicyOrderBy.Name, {
    initPerPage: getUserTablePreference("approvalPoliciesTable", PreferenceKey.PerPage, 20)
  });

  const handlePerPageChange = (newPerPage: number) => {
    setPerPage(newPerPage);
    setUserTablePreference("approvalPoliciesTable", PreferenceKey.PerPage, newPerPage);
  };

  const filteredPolicies = useMemo(
    () =>
      policies
        .filter(({ policyType, environments, name, secretPath }) => {
          if (filters.type && policyType !== filters.type) return false;

          if (
            filters.environmentIds.length &&
            !environments.some((env) => filters.environmentIds.includes(env.id))
          )
            return false;

          const searchValue = search.trim().toLowerCase();

          return (
            name.toLowerCase().includes(searchValue) ||
            environments.some((env) => env.name.toLowerCase().includes(searchValue)) ||
            (secretPath ?? "*").toLowerCase().includes(searchValue)
          );
        })
        .sort((a, b) => {
          const [policyOne, policyTwo] = orderDirection === OrderByDirection.ASC ? [a, b] : [b, a];

          switch (orderBy) {
            case PolicyOrderBy.Type:
              return policyOne.policyType
                .toLowerCase()
                .localeCompare(policyTwo.policyType.toLowerCase());
            case PolicyOrderBy.Environment:
              // eslint-disable-next-line no-case-declarations
              const getFirstEnvName = (policy: { environments: { name: string }[] }) => {
                if (!policy.environments?.length) return "";
                return (
                  policy.environments
                    .map((env) => env.name?.toLowerCase() || "")
                    .filter((name) => name)
                    .sort()[0] || ""
                );
              };

              return getFirstEnvName(policyOne).localeCompare(getFirstEnvName(policyTwo));
            case PolicyOrderBy.SecretPath:
              return (policyOne.secretPath ?? "*")
                .toLowerCase()
                .localeCompare((policyTwo.secretPath ?? "*").toLowerCase());
            case PolicyOrderBy.Name:
            default:
              return policyOne.name.toLowerCase().localeCompare(policyTwo.name.toLowerCase());
          }
        }),
    [policies, filters, search, orderBy, orderDirection]
  );

  useResetPageHelper({
    totalCount: filteredPolicies.length,
    offset,
    setPage
  });

  const handleSort = (column: PolicyOrderBy, direction: TableSortDirection) => {
    setOrderBy(column);
    setOrderDirection(direction === "descending" ? OrderByDirection.DESC : OrderByDirection.ASC);
  };

  const getSortDirection = (column: PolicyOrderBy): TableSortDirection => {
    if (orderBy !== column) return "none";

    return orderDirection === OrderByDirection.DESC ? "descending" : "ascending";
  };

  const getSortIconClassName = (column: PolicyOrderBy) => {
    const direction = getSortDirection(column);

    return cn(
      "transition-transform",
      direction === "descending" && "rotate-180",
      direction === "none" && "opacity-30"
    );
  };

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>
            Policies
            <DocumentationLinkBadge href="https://infisical.com/docs/documentation/platform/pr-workflows" />
          </CardTitle>
          <CardDescription>
            Implement granular policies for access requests and secrets management
          </CardDescription>
          <CardAction>
            <Tooltip open={addPolicyDisabledReason ? undefined : false}>
              <TooltipTrigger asChild>
                <span className="inline-flex">
                  <Button
                    onClick={() => {
                      if (subscription && !subscription?.secretApproval) {
                        openUpgradeGate({
                          intent: SecretApprovalPoliciesUpgradeIntent,
                          paywallKey: "secret-manager.approval-policy-list"
                        });
                        return;
                      }
                      setInitialPolicyType(undefined);
                      handlePopUpOpen("policyForm");
                    }}
                    variant="project"
                    isDisabled={Boolean(addPolicyDisabledReason)}
                  >
                    <PlusIcon />
                    Add Policy
                  </Button>
                </span>
              </TooltipTrigger>
              <TooltipContent>{addPolicyDisabledReason}</TooltipContent>
            </Tooltip>
          </CardAction>
        </CardHeader>
        <CardContent className="@container flex flex-col gap-4">
          {!canReadPolicies ? (
            <AccessRestrictedNotice title="Access Restricted" />
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2 @4xl:flex-nowrap">
                <InputGroup className="min-w-48 flex-[3]">
                  <InputGroupAddon>
                    <SearchIcon />
                  </InputGroupAddon>
                  <InputGroupInput
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search policies by name, type, environment or secret path..."
                    aria-label="Search approval policies"
                  />
                </InputGroup>
                <EnvironmentFilterSelect
                  environments={currentProject.environments}
                  selectedEnvironmentIds={filters.environmentIds}
                  onChange={(environmentIds) => setFilters((prev) => ({ ...prev, environmentIds }))}
                />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton
                      aria-label="Filter policies"
                      variant={filters.type !== null ? "project" : "outline"}
                    >
                      <FilterIcon />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    className="max-h-[70vh] thin-scrollbar overflow-y-auto"
                    align="end"
                  >
                    <DropdownMenuLabel>Policy Type</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={filters.type ?? "all"}
                      onValueChange={(value) =>
                        setFilters((prev) => ({
                          ...prev,
                          type: value === "all" ? null : (value as PolicyType)
                        }))
                      }
                    >
                      <DropdownMenuRadioItem value="all">All Policies</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value={PolicyType.AccessPolicy}>
                        Access Policy
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value={PolicyType.ChangePolicy}>
                        Change Policy
                      </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
              {isPoliciesError && (
                <Alert variant="danger">
                  <CircleAlertIcon />
                  <AlertTitle>Could not load all approval policies</AlertTitle>
                  <AlertDescription>
                    <span>Retry to restore the complete policy list.</span>
                    <Button
                      size="xs"
                      variant="danger"
                      isPending={isPoliciesRetrying}
                      isDisabled={isPoliciesRetrying}
                      onClick={() => {
                        refetchAccessPolicies().catch(() => undefined);
                        refetchSecretPolicies().catch(() => undefined);
                      }}
                    >
                      <RefreshCwIcon />
                      Retry
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
              {isApproverOptionsError && (
                <Alert variant="danger">
                  <CircleAlertIcon />
                  <AlertTitle>Could not load all approver suggestions</AlertTitle>
                  <AlertDescription>
                    <span>Enter an exact project member email or retry.</span>
                    <Button
                      size="xs"
                      variant="danger"
                      isPending={isApproverOptionsRetrying}
                      isDisabled={isApproverOptionsRetrying}
                      onClick={() => {
                        if (canReadMembers) refetchMembers().catch(() => undefined);
                        if (canReadGroups) refetchGroups().catch(() => undefined);
                      }}
                    >
                      <RefreshCwIcon />
                      Retry
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
              {(isPoliciesLoading || filteredPolicies.length > 0) && (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead
                        sortDirection={getSortDirection(PolicyOrderBy.Name)}
                        onSortChange={(direction) => handleSort(PolicyOrderBy.Name, direction)}
                      >
                        Name
                        <ChevronDownIcon className={getSortIconClassName(PolicyOrderBy.Name)} />
                      </TableHead>
                      <TableHead
                        sortDirection={getSortDirection(PolicyOrderBy.Environment)}
                        onSortChange={(direction) =>
                          handleSort(PolicyOrderBy.Environment, direction)
                        }
                      >
                        Environment
                        <ChevronDownIcon
                          className={getSortIconClassName(PolicyOrderBy.Environment)}
                        />
                      </TableHead>
                      <TableHead
                        sortDirection={getSortDirection(PolicyOrderBy.SecretPath)}
                        onSortChange={(direction) =>
                          handleSort(PolicyOrderBy.SecretPath, direction)
                        }
                      >
                        Secret Path
                        <ChevronDownIcon
                          className={getSortIconClassName(PolicyOrderBy.SecretPath)}
                        />
                      </TableHead>
                      <TableHead
                        sortDirection={getSortDirection(PolicyOrderBy.Type)}
                        onSortChange={(direction) => handleSort(PolicyOrderBy.Type, direction)}
                      >
                        Type
                        <ChevronDownIcon className={getSortIconClassName(PolicyOrderBy.Type)} />
                      </TableHead>
                      <TableHead variant="action" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {isPoliciesLoading &&
                      Array.from({ length: 5 }).map((_, idx) => (
                        // eslint-disable-next-line react/no-array-index-key
                        <TableRow key={`policy-skeleton-${idx}`}>
                          <TableCell>
                            <Skeleton className="h-5" />
                          </TableCell>
                          <TableCell>
                            <Skeleton className="h-5" />
                          </TableCell>
                          <TableCell>
                            <Skeleton className="h-5" />
                          </TableCell>
                          <TableCell>
                            <Skeleton className="h-5" />
                          </TableCell>
                          <TableCell>
                            <Skeleton className="h-5" />
                          </TableCell>
                        </TableRow>
                      ))}
                    {!isPoliciesLoading &&
                      !!currentProject &&
                      filteredPolicies
                        ?.slice(offset, perPage * page)
                        .map((policy) => (
                          <ApprovalPolicyRow
                            policy={policy}
                            key={policy.id}
                            members={members}
                            groups={groups}
                            canEdit={canEditPolicies}
                            canDelete={canDeletePolicies}
                            onEdit={() => handlePopUpOpen("policyForm", policy)}
                            onDelete={() => handlePopUpOpen("deletePolicy", policy)}
                          />
                        ))}
                  </TableBody>
                </Table>
              )}
              {!isPoliciesLoading && !isPoliciesError && !policies?.length && (
                <Empty className="border">
                  <EmptyHeader>
                    <EmptyTitle>No Policies Found</EmptyTitle>
                    <EmptyDescription>
                      Create a policy to require approval for secret changes and access requests.
                    </EmptyDescription>
                  </EmptyHeader>
                  {canCreatePolicies && (
                    <EmptyContent>
                      <Button
                        variant="project"
                        size="sm"
                        onClick={() => {
                          if (subscription && !subscription.secretApproval) {
                            openUpgradeGate({
                              intent: SecretApprovalPoliciesUpgradeIntent,
                              paywallKey: "secret-manager.approval-policy-list"
                            });
                          } else {
                            setInitialPolicyType(undefined);
                            handlePopUpOpen("policyForm");
                          }
                        }}
                      >
                        <PlusIcon />
                        Configure Policy
                      </Button>
                    </EmptyContent>
                  )}
                </Empty>
              )}
              {Boolean(
                !filteredPolicies.length &&
                policies.length &&
                !isPoliciesLoading &&
                !isPoliciesError
              ) && (
                <Empty className="border">
                  <EmptyHeader>
                    <EmptyTitle>No Policies Match Search</EmptyTitle>
                    <EmptyDescription>Try adjusting your search or filters.</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
              {Boolean(filteredPolicies.length) && (
                <Pagination
                  count={filteredPolicies.length}
                  page={page}
                  perPage={perPage}
                  onChangePage={setPage}
                  onChangePerPage={handlePerPageChange}
                />
              )}
            </>
          )}
        </CardContent>
      </Card>
      <AccessPolicyForm
        key={initialPolicyType ?? "default"}
        initialPolicyType={initialPolicyType}
        projectId={currentProject.id}
        projectSlug={currentProject.slug}
        isOpen={popUp.policyForm.isOpen}
        onToggle={(isOpen) => handlePopUpToggle("policyForm", isOpen)}
        members={members}
        groups={groups}
        identities={identityMemberships?.identityMemberships}
        hasApproverOptionsError={isApproverOptionsError}
        isRetryingApproverOptions={isApproverOptionsRetrying}
        onRetryApproverOptions={() => {
          if (canReadMembers) refetchMembers().catch(() => undefined);
          if (canReadGroups) refetchGroups().catch(() => undefined);
        }}
        editValues={popUp.policyForm.data as TAccessApprovalPolicy}
      />
      {popUp.deletePolicy.data && (
        <RemoveApprovalPolicyModal
          isOpen={popUp.deletePolicy.isOpen}
          onOpenChange={(isOpen) => handlePopUpToggle("deletePolicy", isOpen)}
          policyType={popUp.deletePolicy.data.policyType}
          policyId={popUp.deletePolicy.data.id}
        />
      )}
      {upgradeGate}
    </>
  );
};
