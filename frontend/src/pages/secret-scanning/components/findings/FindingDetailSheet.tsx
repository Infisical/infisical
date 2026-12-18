import { type ReactNode, useEffect, useEffectEvent, useState } from "react";
import { format } from "date-fns";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";

import { ProjectPermissionCan } from "@app/components/permissions";
import { SecretScanningDataSourceIcon } from "@app/components/secret-scanning";
import {
  Button,
  ButtonGroup,
  Detail,
  DetailLabel,
  DetailValue,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  Separator,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Skeleton,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  ProjectPermissionSecretScanningFindingActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { formatLocationCount, formatSecretScanningRule } from "@app/helpers/secretScanningV2";
import {
  SecretScanningFindingStatus,
  TSecretScanningFinding,
  useListSecretScanningFindingLocations
} from "@app/hooks/api/secretScanningV2";

import { FindingLocationList } from "./FindingLocationList";
import { FindingStatusBadge } from "./FindingStatusBadge";

type Props = {
  finding?: TSecretScanningFinding;
  focusResourceId: string | null;
  position: { index: number; total: number } | null;
  onClose: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onChangeStatus: (status: SecretScanningFindingStatus) => void;
  isReopening: boolean;
};

const formatDate = (date: string | Date) => format(new Date(date), "MMM d, yyyy h:mm a");

const FOUND_IN_PREVIEW_COUNT = 2;

const FoundInList = ({ resources }: { resources: TSecretScanningFinding["resources"] }) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const hiddenCount = resources.length - FOUND_IN_PREVIEW_COUNT;
  const visible =
    isExpanded || hiddenCount <= 0 ? resources : resources.slice(0, FOUND_IN_PREVIEW_COUNT);

  return (
    <ul className="flex flex-col gap-1">
      {visible.map((resource) => (
        <li key={resource.id} className="flex items-center gap-2">
          <SecretScanningDataSourceIcon
            type={resource.dataSourceType}
            dataSourceName={resource.dataSourceName}
            className="size-3.5"
          />
          <span className="truncate">{resource.name}</span>
          <span className="shrink-0 text-xs text-muted">
            {formatLocationCount(resource.locationCount)}
          </span>
        </li>
      ))}
      {hiddenCount > 0 && (
        <li>
          <Button
            variant="link"
            size="xs"
            className="px-0"
            onClick={() => setIsExpanded(!isExpanded)}
          >
            {isExpanded ? "Show Less" : `+${hiddenCount} More`}
          </Button>
        </li>
      )}
    </ul>
  );
};

const NOT_IN_LIST = "This finding isn't in the current list";

const StepButton = ({
  label,
  shortcut,
  blocked,
  onClick,
  children
}: {
  label: string;
  shortcut: string;
  blocked?: string;
  onClick: () => void;
  children: ReactNode;
}) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <span>
        <IconButton
          variant="ghost"
          size="sm"
          aria-label={label}
          isDisabled={Boolean(blocked)}
          onClick={onClick}
        >
          {children}
        </IconButton>
      </span>
    </TooltipTrigger>
    <TooltipContent>{blocked ?? `${label} (${shortcut})`}</TooltipContent>
  </Tooltip>
);

const FindingStepper = ({
  position,
  onPrevious,
  onNext
}: Pick<Props, "position" | "onPrevious" | "onNext">) => (
  <div className="-ml-2 flex items-center">
    <StepButton
      label="Previous finding"
      shortcut="K"
      blocked={
        (!position && NOT_IN_LIST) ||
        (position?.index === 0 && "Already at the first finding") ||
        undefined
      }
      onClick={onPrevious}
    >
      <ChevronUpIcon />
    </StepButton>
    <StepButton
      label="Next finding"
      shortcut="J"
      blocked={
        (!position && NOT_IN_LIST) ||
        (position && position.index >= position.total - 1 && "Already at the last finding") ||
        undefined
      }
      onClick={onNext}
    >
      <ChevronDownIcon />
    </StepButton>
    {position && (
      <span className="ml-1 text-xs whitespace-nowrap text-muted">
        {position.index + 1} of {position.total}
      </span>
    )}
  </div>
);

export const FindingDetailSheet = ({
  finding,
  focusResourceId,
  position,
  onClose,
  onPrevious,
  onNext,
  onChangeStatus,
  isReopening
}: Props) => {
  // the newest location's rule description stands for the finding's
  const { data: locationPages, isPending: isDescriptionPending } =
    useListSecretScanningFindingLocations(finding?.id ?? "");
  const description = locationPages?.pages[0]?.locations[0]?.details.description || undefined;
  // decided once per finding, so a description that loads late or turns out empty never resizes the header
  const [slot, setSlot] = useState<{ findingId: string; isReserved: boolean }>();
  if (finding && slot?.findingId !== finding.id)
    setSlot({ findingId: finding.id, isReserved: isDescriptionPending || Boolean(description) });
  const isDescriptionReserved =
    slot?.findingId === finding?.id ? slot?.isReserved : isDescriptionPending;
  const isOpen = Boolean(finding);
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    if (
      target?.closest(
        'input, textarea, select, [contenteditable="true"], [role="menu"], [role="listbox"], [role="alertdialog"]'
      )
    )
      return;
    if (document.querySelectorAll('[role="dialog"]').length > 1) return;
    if (event.key === "j") onNext();
    if (event.key === "k") onPrevious();
  });
  useEffect(() => {
    if (!isOpen) return undefined;
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, [isOpen]);
  const dataSourceNames = [
    ...new Map(
      (finding?.resources ?? []).map((resource) => [resource.dataSourceId, resource.dataSourceName])
    ).values()
  ];

  return (
    <Sheet open={Boolean(finding)} onOpenChange={(open) => !open && onClose()}>
      <SheetContent size="form" onOpenAutoFocus={(event) => event.preventDefault()}>
        {finding && (
          <>
            <SheetHeader>
              <span className="min-w-0 truncate pr-8 text-xs text-muted">
                {dataSourceNames.join(", ")}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <SheetTitle>{formatSecretScanningRule(finding.rule)}</SheetTitle>
                <FindingStatusBadge status={finding.status} />
              </div>
              {isDescriptionReserved && (
                <SheetDescription asChild>
                  <div className="flex h-5 items-center" title={description}>
                    {isDescriptionPending ? (
                      <Skeleton className="h-3 w-2/3" />
                    ) : (
                      <span className="truncate">{description}</span>
                    )}
                  </div>
                </SheetDescription>
              )}
            </SheetHeader>

            <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
              <div className="grid grid-cols-2 gap-4">
                <Detail className="col-span-2">
                  <DetailLabel>Found In</DetailLabel>
                  <DetailValue>
                    <FoundInList key={finding.id} resources={finding.resources} />
                  </DetailValue>
                </Detail>
                <Detail>
                  <DetailLabel>Last Detected</DetailLabel>
                  <DetailValue>{formatDate(finding.lastDetectedAt)}</DetailValue>
                </Detail>
                <Detail>
                  <DetailLabel>First Detected</DetailLabel>
                  <DetailValue>{formatDate(finding.createdAt)}</DetailValue>
                </Detail>
                {finding.triageComment && (
                  <Detail className="col-span-2">
                    <DetailLabel>Comment</DetailLabel>
                    <DetailValue>
                      <p className="whitespace-pre-wrap">{finding.triageComment}</p>
                    </DetailValue>
                  </Detail>
                )}
              </div>
              <Separator />
              <FindingLocationList
                key={finding.id}
                findingId={finding.id}
                locationCount={finding.locationCount}
                resources={finding.resources}
                initialResourceId={focusResourceId}
              />
            </div>

            <Separator />
            <SheetFooter className="items-center">
              <FindingStepper position={position} onPrevious={onPrevious} onNext={onNext} />
              <div className="ml-auto">
                <ProjectPermissionCan
                  I={ProjectPermissionSecretScanningFindingActions.Update}
                  a={ProjectPermissionSub.SecretScanningFindings}
                >
                  {(isAllowed) =>
                    finding.status === SecretScanningFindingStatus.Unresolved ? (
                      <ButtonGroup>
                        <Button
                          variant="success"
                          size="sm"
                          isDisabled={!isAllowed}
                          onClick={() => onChangeStatus(SecretScanningFindingStatus.Resolved)}
                        >
                          Mark Resolved
                        </Button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <IconButton
                              variant="success"
                              size="sm"
                              aria-label="More status options"
                              isDisabled={!isAllowed}
                            >
                              <ChevronDownIcon />
                            </IconButton>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              onClick={() =>
                                onChangeStatus(SecretScanningFindingStatus.FalsePositive)
                              }
                            >
                              Mark False Positive
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              onClick={() => onChangeStatus(SecretScanningFindingStatus.Ignore)}
                            >
                              Ignore
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </ButtonGroup>
                    ) : (
                      <Button
                        variant="outline"
                        size="sm"
                        isDisabled={!isAllowed || isReopening}
                        isPending={isReopening}
                        onClick={() => onChangeStatus(SecretScanningFindingStatus.Unresolved)}
                      >
                        Reopen
                      </Button>
                    )
                  }
                </ProjectPermissionCan>
              </div>
            </SheetFooter>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
};
