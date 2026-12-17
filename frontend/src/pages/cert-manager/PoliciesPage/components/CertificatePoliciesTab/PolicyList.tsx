import { useCallback } from "react";
import {
  CheckIcon,
  CopyIcon,
  InfoIcon,
  MoreHorizontalIcon,
  PencilIcon,
  Trash2Icon
} from "lucide-react";

import { copyToClipboardOrNotify, createNotification } from "@app/components/notifications";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  RowLink,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { useProject } from "@app/context";
import { getInstancePinningLink } from "@app/helpers/project";
import { useToggle } from "@app/hooks";
import { TCertificatePolicy, useListCertificatePolicies } from "@app/hooks/api/certificatePolicies";
import { PkiResourceType } from "@app/hooks/api/pkiResourceAccess/types";

import { BlockedActionTooltip } from "../../../CertificatesPage/components/BlockedActionTooltip";
import { PkiResourceRoleBadge, usePkiRowGates } from "../../../components/PkiResourceAccess";

interface Props {
  onEditPolicy: (policy: TCertificatePolicy) => void;
  onDeletePolicy: (policy: TCertificatePolicy) => void;
}

export const PolicyList = ({ onEditPolicy, onDeletePolicy }: Props) => {
  const { currentProject } = useProject();
  const [isIdCopied, setIsIdCopied] = useToggle(false);
  const gates = usePkiRowGates(PkiResourceType.CertificatePolicy);

  const { data, isLoading } = useListCertificatePolicies({
    limit: 100,
    offset: 0
  });

  const policies = data?.certificatePolicies || [];

  const handleCopyId = useCallback(
    async (policyId: string) => {
      if (!(await copyToClipboardOrNotify(policyId))) return;
      setIsIdCopied.on();
      createNotification({
        text: "Policy ID copied to clipboard",
        type: "info"
      });

      setTimeout(() => setIsIdCopied.off(), 2000);
    },
    [setIsIdCopied]
  );

  if (!currentProject?.id) {
    return null;
  }

  const formatDate = (dateString: string) => new Date(dateString).toLocaleDateString();

  if (isLoading) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  }

  if (!policies || policies.length === 0) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyTitle>No existing certificate policies</EmptyTitle>
          <EmptyDescription>
            Create a policy to set the rules your certificates must follow when issued.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Created</TableHead>
          <TableHead>Access</TableHead>
          <TableHead className="w-5" />
        </TableRow>
      </TableHeader>
      <TableBody>
        {policies.map((policy) => {
          const editReason = gates.editReason(policy.id);
          const deleteReason = gates.deleteReason(policy.id);

          return (
            <TableRow key={policy.id} linked>
              <TableCell>
                <div className="flex items-center gap-2">
                  <RowLink
                    {...getInstancePinningLink(
                      currentProject.orgId,
                      currentProject,
                      `certificate-policies/${policy.id}`
                    )!}
                    className="hover:underline"
                  >
                    {policy.name}
                  </RowLink>
                  {policy.description && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <InfoIcon className="size-3.5 text-muted" />
                      </TooltipTrigger>
                      <TooltipContent>{policy.description}</TooltipContent>
                    </Tooltip>
                  )}
                </div>
              </TableCell>
              <TableCell>
                <span className="text-sm">{formatDate(policy.createdAt)}</span>
              </TableCell>
              <TableCell data-row-interactive>
                <PkiResourceRoleBadge
                  resourceType={PkiResourceType.CertificatePolicy}
                  resourceId={policy.id}
                  role={gates.role(policy.id)}
                  isProjectAdmin={gates.isProjectAdmin}
                  isLoading={gates.isLoading}
                  isError={gates.isError}
                />
              </TableCell>
              <TableCell className="text-right" data-row-interactive>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton variant="ghost" size="xs" aria-label="Policy actions">
                      <MoreHorizontalIcon />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent className="min-w-40" align="end" sideOffset={2}>
                    <DropdownMenuItem
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCopyId(policy.id);
                      }}
                    >
                      {isIdCopied ? <CheckIcon /> : <CopyIcon />}
                      Copy Policy ID
                    </DropdownMenuItem>
                    <BlockedActionTooltip reason={editReason}>
                      <DropdownMenuItem
                        isDisabled={Boolean(editReason)}
                        isDisabledFocusable={Boolean(editReason)}
                        onClick={(e) => {
                          e.stopPropagation();
                          onEditPolicy(policy);
                        }}
                      >
                        <PencilIcon />
                        Edit Policy
                      </DropdownMenuItem>
                    </BlockedActionTooltip>
                    <BlockedActionTooltip reason={deleteReason}>
                      <DropdownMenuItem
                        variant="danger"
                        isDisabled={Boolean(deleteReason)}
                        isDisabledFocusable={Boolean(deleteReason)}
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeletePolicy(policy);
                        }}
                      >
                        <Trash2Icon />
                        Delete Policy
                      </DropdownMenuItem>
                    </BlockedActionTooltip>
                  </DropdownMenuContent>
                </DropdownMenu>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
};
