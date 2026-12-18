/* eslint-disable no-nested-ternary */
import { Fragment, useEffect, useRef, useState } from "react";
import { format } from "date-fns";
import {
  BanIcon,
  CheckIcon,
  ChevronDownIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestIcon,
  HourglassIcon,
  InfoIcon,
  KeyRoundIcon,
  MessageSquareIcon,
  ShieldAlertIcon,
  UserXIcon,
  ZapIcon
} from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Alert,
  AlertTitle,
  Badge,
  Button,
  ButtonGroup,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Detail,
  DetailGroup,
  DetailLabel,
  DetailValue,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Field,
  FieldLabel,
  IconButton,
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemSeparator,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Skeleton,
  TextArea,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { cn } from "@app/components/v3/utils";
import { useOrganization, useProject, useUser } from "@app/context";
import {
  useGetSecretApprovalRequestDetails,
  useGetSecretImports,
  usePerformSecretApprovalRequestMerge,
  useSubmitSecretApprovalAutoApproval,
  useUpdateSecretApprovalReviewStatus
} from "@app/hooks/api";
import { ApprovalStatus, CommitType } from "@app/hooks/api/types";
import { analytics, AnalyticsEvent } from "@app/lib/analytics";
import {
  formatReservedPaths,
  getImportRequestDestinationPath,
  isImportChangeRequest
} from "@app/lib/fn/string";
import {
  AutoApprovalRequestInputs,
  getInputKey,
  toAutoApprovalInputValues
} from "@app/pages/pam/components/auto-approval/AutoApprovalRequestInputs";
import { AutoApprovalResults } from "@app/pages/pam/components/auto-approval/AutoApprovalResults";

import { SecretApprovalRequestAction } from "./SecretApprovalRequestAction";
import { SecretApprovalRequestChangeItem } from "./SecretApprovalRequestChangeItem";

export const generateCommitText = (
  commits: { op: CommitType }[] = [],
  isReplicated = false,
  showChangeRequestIcon = false
) => {
  if (isReplicated) {
    return (
      <span className="flex items-center">
        <Badge variant="info" iconPosition={showChangeRequestIcon ? "left" : undefined}>
          {showChangeRequestIcon && <GitPullRequestIcon />}
          {commits.length} Secret{commits.length > 1 ? "s" : ""} Pending Import
        </Badge>
      </span>
    );
  }

  const score: Record<string, number> = {};
  commits.forEach(({ op }) => {
    score[op] = (score?.[op] || 0) + 1;
  });

  const changeBadges = (
    [
      { count: score[CommitType.CREATE] ?? 0, label: "Add", variant: "success" },
      { count: score[CommitType.UPDATE] ?? 0, label: "Update", variant: "warning" },
      { count: score[CommitType.DELETE] ?? 0, label: "Delete", variant: "danger" }
    ] as const
  ).filter(({ count }) => count > 0);

  return (
    <span className="flex items-center gap-1.5">
      {changeBadges.map(({ label, count, variant }, index) => (
        <Badge
          key={label}
          variant={variant}
          iconPosition={showChangeRequestIcon && index === 0 ? "left" : undefined}
        >
          {showChangeRequestIcon && index === 0 && <GitPullRequestIcon />}
          {label} {count}
        </Badge>
      ))}
    </span>
  );
};

const getReviewStatusBadge = (status?: ApprovalStatus) => {
  if (status === ApprovalStatus.APPROVED)
    return (
      <Badge variant="success">
        <CheckIcon />
        Approved
      </Badge>
    );
  if (status === ApprovalStatus.REJECTED)
    return (
      <Badge variant="danger">
        <BanIcon />
        Rejected
      </Badge>
    );
  return (
    <Badge variant="warning">
      <HourglassIcon />
      Pending
    </Badge>
  );
};

const TruncatedSecretPath = ({ value }: { value: string }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);

  return (
    <Tooltip
      open={open}
      onOpenChange={(next) => {
        const el = ref.current;
        const isTruncated = !!el && el.scrollWidth > el.clientWidth;
        setOpen(next && isTruncated);
      }}
    >
      <TooltipTrigger asChild>
        <div ref={ref} className="truncate text-sm text-foreground">
          {value}
        </div>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs break-words">{value}</TooltipContent>
    </Tooltip>
  );
};

type Props = {
  approvalRequestId: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  focusAutoApproval?: boolean;
};

export const SecretApprovalRequestChanges = ({
  approvalRequestId,
  isOpen,
  onOpenChange,
  focusAutoApproval = false
}: Props) => {
  const { user: userSession } = useUser();
  const { currentOrg } = useOrganization();
  const { currentProject, projectId } = useProject();
  const [comment, setComment] = useState("");
  const [willMerge, setWillMerge] = useState(false);
  const [isReviewPopoverOpen, setIsReviewPopoverOpen] = useState(false);
  const [autoApprovalValues, setAutoApprovalValues] = useState<Record<string, string>>({});

  // Reset the review draft whenever the request changes (or the sheet closes, which
  // sets approvalRequestId to "") so state never carries over to a different request.
  useEffect(() => {
    setComment("");
    setIsReviewPopoverOpen(false);
    setAutoApprovalValues({});
  }, [approvalRequestId]);

  const { data: secretApprovalRequestDetails, isPending: isLoading } =
    useGetSecretApprovalRequestDetails({
      id: approvalRequestId,
      options: { enabled: isOpen }
    });

  const pinnedImportId = secretApprovalRequestDetails?.secretImportId;
  const approvalSecretPath = getImportRequestDestinationPath(secretApprovalRequestDetails);
  const { data: secretImports } = useGetSecretImports({
    environment: secretApprovalRequestDetails?.environment || "",
    projectId,
    path: approvalSecretPath,
    options: { enabled: isOpen && Boolean(secretApprovalRequestDetails?.environment) }
  });

  const legacyReplicatedImport = secretApprovalRequestDetails?.isReplicated
    ? secretImports?.find(
        (el) => secretApprovalRequestDetails?.secretPath?.includes(el.id) && el.isReplication
      )
    : undefined;
  const replicatedImport = pinnedImportId
    ? secretImports?.find((el) => el.id === pinnedImportId)
    : legacyReplicatedImport;

  const {
    mutateAsync: updateSecretApprovalRequestStatus,
    isPending: isUpdatingRequestStatus,
    variables
  } = useUpdateSecretApprovalReviewStatus();

  const { mutateAsync: performSecretApprovalMerge } = usePerformSecretApprovalRequestMerge();

  const { mutate: submitAutoApproval, isPending: isSubmittingAutoApproval } =
    useSubmitSecretApprovalAutoApproval();

  const handleSubmitAutoApproval = () => {
    if (!secretApprovalRequestDetails) return;
    submitAutoApproval(
      {
        id: approvalRequestId,
        projectId,
        autoApprovalInputs: toAutoApprovalInputValues(
          secretApprovalRequestDetails.autoApprovalInputs,
          autoApprovalValues
        )
      },
      {
        onSuccess: ({ autoApprovedAt }) => {
          setAutoApprovalValues({});
          if (autoApprovedAt) {
            createNotification({ type: "success", text: "Change request auto-approved." });
            return;
          }
          createNotification({
            type: "info",
            text: "No auto-approval rule approved the change request. It needs a review from its approvers."
          });
        }
      }
    );
  };

  const handleReview = async (
    status: ApprovalStatus,
    { notify = true, mergeRequested = false }: { notify?: boolean; mergeRequested?: boolean } = {}
  ) => {
    if (!secretApprovalRequestDetails) return;
    analytics.captureForOrganization(AnalyticsEvent.SecretApprovalReviewSubmitted, currentOrg.id, {
      projectId,
      mode: "single",
      decision: status === ApprovalStatus.REJECTED ? "rejected" : "approved",
      requestCount: 1,
      entryPoint: "request-detail",
      mergeRequested
    });
    await updateSecretApprovalRequestStatus({
      id: approvalRequestId,
      status,
      comment,
      projectId
    });
    if (notify) {
      createNotification({
        type: "success",
        text: `Successfully ${status} the request`
      });
    }
    setComment("");
    setIsReviewPopoverOpen(false);
  };

  const handleApproveAndMerge = async () => {
    if (!secretApprovalRequestDetails) return;
    try {
      setWillMerge(true);
      await handleReview(ApprovalStatus.APPROVED, { notify: false, mergeRequested: true });
      await performSecretApprovalMerge({
        projectId,
        id: secretApprovalRequestDetails.id,
        environment: secretApprovalRequestDetails.environment,
        secretPath: secretApprovalRequestDetails.secretPath
      });
      createNotification({
        type: "success",
        text: "Successfully merged the request"
      });
    } catch {
      // Approval or merge failed, error already shown via mutation
    } finally {
      setWillMerge(false);
    }
  };

  const reviewedUsers = secretApprovalRequestDetails?.reviewers?.reduce<
    Record<
      string,
      { status: ApprovalStatus; comment: string; isOrgMembershipActive: boolean; createdAt: Date }
    >
  >(
    (prev, curr) => ({
      ...prev,
      [curr.userId]: {
        status: curr.status,
        comment: curr.comment,
        isOrgMembershipActive: curr.isOrgMembershipActive,
        createdAt: curr.createdAt
      }
    }),
    {}
  );

  const isCommitter = secretApprovalRequestDetails?.committerUserId === userSession.id;
  const shouldBlockSelfReview =
    secretApprovalRequestDetails?.policy?.allowedSelfApprovals === false && isCommitter;
  const canApprove = secretApprovalRequestDetails?.policy?.approvers?.some(
    ({ userId }) => userId === userSession.id
  );
  const isBypasser =
    !secretApprovalRequestDetails?.policy?.bypassers ||
    !secretApprovalRequestDetails.policy.bypassers.length ||
    secretApprovalRequestDetails.policy.bypassers.some(({ userId }) => userId === userSession.id);

  const hasMerged = secretApprovalRequestDetails?.hasMerged;
  const approvalsRequired = secretApprovalRequestDetails?.policy?.approvals ?? 0;
  const autoApproval = secretApprovalRequestDetails?.autoApproval;
  const isAutoApproved = Boolean(autoApproval?.approvedAt);
  const autoApprovalInputs = secretApprovalRequestDetails?.autoApprovalInputs ?? [];
  const canSubmitAutoApproval = Boolean(secretApprovalRequestDetails?.canSubmitAutoApproval);
  const hasFailedAutoApproval = Boolean(secretApprovalRequestDetails?.hasFailedAutoApproval);
  const isAutoApprovalInputRequired = Boolean(
    secretApprovalRequestDetails?.policy?.isAutoApprovalInputRequired
  );
  const autoApprovalCardRef = useRef<HTMLDivElement>(null);
  const focusedAutoApprovalRequestId = useRef<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      focusedAutoApprovalRequestId.current = null;
      return undefined;
    }
    if (!focusAutoApproval || !canSubmitAutoApproval) return undefined;
    if (focusedAutoApprovalRequestId.current === approvalRequestId) return undefined;
    // Deferred a frame so it runs after the sheet moves focus into itself on open.
    const frame = requestAnimationFrame(() => {
      const card = autoApprovalCardRef.current;
      if (!card) return;
      focusedAutoApprovalRequestId.current = approvalRequestId;
      card.scrollIntoView({ block: "nearest" });
      card.querySelector<HTMLElement>("input, button:not(:disabled)")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen, focusAutoApproval, canSubmitAutoApproval, approvalRequestId]);
  const autoApprovalInputsRequiredTogether = Boolean(
    secretApprovalRequestDetails?.policy?.autoApprovalInputsRequiredTogether
  );
  const autoApprovalInputLabels = [
    ...new Set(autoApprovalInputs.map((input) => `a ${input.label}`))
  ].join(autoApprovalInputsRequiredTogether ? " and " : " or ");
  const hasAutoApprovalInputValue = (input: (typeof autoApprovalInputs)[number]) =>
    Boolean(autoApprovalValues[getInputKey(input)]?.trim());
  const canSubmitAutoApprovalInputs =
    !isAutoApprovalInputRequired ||
    (autoApprovalInputsRequiredTogether
      ? autoApprovalInputs.every(hasAutoApprovalInputValue)
      : autoApprovalInputs.some(hasAutoApprovalInputValue));
  const isMergable =
    isAutoApproved ||
    approvalsRequired <=
      (secretApprovalRequestDetails?.policy?.approvers?.filter(
        ({ userId }) => reviewedUsers?.[userId]?.status === ApprovalStatus.APPROVED
      ).length ?? 0);
  const isMergableUponApprove =
    approvalsRequired <=
    (secretApprovalRequestDetails?.policy?.approvers?.filter(
      ({ userId }) =>
        userId === userSession.id || reviewedUsers?.[userId]?.status === ApprovalStatus.APPROVED
    ).length ?? 0);

  const isApproving = variables?.status === ApprovalStatus.APPROVED && isUpdatingRequestStatus;
  const isRejecting = variables?.status === ApprovalStatus.REJECTED && isUpdatingRequestStatus;
  const actionInFlight = isUpdatingRequestStatus || willMerge;

  const myReview = reviewedUsers?.[userSession.id];

  // Opening the review popover (via the "Review changes" / "Update review" trigger) seeds the
  // draft with any existing review comment so editing starts from the current value.
  const handleReviewPopoverOpenChange = (open: boolean) => {
    if (open) setComment(myReview?.comment ?? "");
    setIsReviewPopoverOpen(open);
  };

  const canReview = Boolean(
    secretApprovalRequestDetails &&
    !hasMerged &&
    secretApprovalRequestDetails.status === "open" &&
    !shouldBlockSelfReview &&
    canApprove
  );

  const importSource = `${replicatedImport?.importEnv?.slug ?? ""} ${
    replicatedImport?.importPath ?? ""
  }`.trim();
  const isReplicated = isImportChangeRequest(secretApprovalRequestDetails);
  const getChangesStatusAlert = () => {
    if (hasMerged) {
      return {
        variant: "success" as const,
        icon: <CheckIcon />,
        title: isReplicated
          ? `These changes were approved and added to the secret import from ${importSource}.`
          : "These secret changes were approved and applied to the target environment and path."
      };
    }

    if (secretApprovalRequestDetails?.status === "close") {
      return {
        variant: "danger" as const,
        icon: <GitPullRequestClosedIcon />,
        title: isReplicated
          ? "This change request was closed. These changes were not added to the secret import."
          : "This change request was closed. These secret changes were not applied to the target environment and path."
      };
    }

    return null;
  };
  const changesStatusAlert = getChangesStatusAlert();

  const committerUser = secretApprovalRequestDetails?.committerUser;
  const committerIdentity = secretApprovalRequestDetails?.committerIdentity;
  const environmentName = secretApprovalRequestDetails
    ? (currentProject?.environments.find(
        (env) => env.slug === secretApprovalRequestDetails.environment
      )?.name ?? secretApprovalRequestDetails.environment)
    : "";

  // Build the reviewer list: required approvers first, then any extra reviewers.
  const reviewerRows = secretApprovalRequestDetails
    ? [
        ...secretApprovalRequestDetails.policy.approvers
          .filter((approver) => !(shouldBlockSelfReview && approver.userId === userSession.id))
          .map((approver) => ({
            userId: approver.userId,
            firstName: approver.firstName,
            lastName: approver.lastName,
            email: approver.email,
            isOrgMembershipActive: approver.isOrgMembershipActive,
            isRequired: true
          })),
        ...secretApprovalRequestDetails.reviewers
          .filter(
            (reviewer) =>
              !secretApprovalRequestDetails.policy.approvers.some(
                ({ userId }) => userId === reviewer.userId
              )
          )
          .map((reviewer) => ({
            userId: reviewer.userId,
            firstName: reviewer.firstName,
            lastName: reviewer.lastName,
            email: reviewer.email,
            isOrgMembershipActive: reviewer.isOrgMembershipActive,
            isRequired: false
          }))
      ]
    : [];

  const reviewForm = (
    <div className="flex flex-col gap-3">
      <span className="text-sm font-medium text-foreground">
        {myReview ? "Update your review" : "Finish your review"}
      </span>
      <Field>
        <FieldLabel htmlFor="review-comment">Comment (optional)</FieldLabel>
        <TextArea
          id="review-comment"
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder="Leave a comment..."
          rows={3}
        />
      </Field>
      <div className="flex gap-2">
        <ButtonGroup>
          {isMergableUponApprove ? (
            <>
              <Button
                variant="project"
                size="sm"
                isPending={willMerge}
                isDisabled={actionInFlight}
                onClick={handleApproveAndMerge}
              >
                <GitMergeIcon />
                Approve & Merge
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton
                    variant="project"
                    size="sm"
                    aria-label="More approval options"
                    isDisabled={actionInFlight}
                  >
                    <ChevronDownIcon />
                  </IconButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="z-[80]">
                  <DropdownMenuItem onClick={() => handleReview(ApprovalStatus.APPROVED)}>
                    <CheckIcon />
                    Approve
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ) : (
            <Button
              variant="project"
              size="sm"
              isPending={isApproving && !willMerge}
              isDisabled={actionInFlight}
              onClick={() => handleReview(ApprovalStatus.APPROVED)}
            >
              <CheckIcon />
              Approve
            </Button>
          )}
        </ButtonGroup>
        <Button
          variant="danger"
          size="sm"
          isPending={isRejecting}
          isDisabled={actionInFlight}
          onClick={() => handleReview(ApprovalStatus.REJECTED)}
        >
          <BanIcon />
          Reject
        </Button>
      </div>
    </div>
  );

  // GitHub-style review entry point that opens the review form in a popover. When the user has
  // already reviewed, the "Update Review" button sits top-right of the "Your review" section
  // header; otherwise the "Review Changes" button sits below the prompt.
  const reviewPopover = canReview ? (
    <Popover open={isReviewPopoverOpen} onOpenChange={handleReviewPopoverOpenChange}>
      <PopoverTrigger asChild>
        <Button variant={myReview ? "outline" : "project"} size="sm" className="shrink-0">
          <GitPullRequestIcon />
          {myReview ? "Update Review" : "Review Changes"}
        </Button>
      </PopoverTrigger>
      <PopoverContent align={myReview ? "end" : "start"} className="w-96">
        {reviewForm}
      </PopoverContent>
    </Popover>
  ) : null;

  const reviewControls = canReview ? (
    <div className="-mx-4 mt-auto flex shrink-0 flex-col gap-3 border-t border-border px-4 pt-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground">Your review</span>
        {myReview && reviewPopover}
      </div>
      {myReview ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            {getReviewStatusBadge(myReview.status)}
            {myReview.createdAt && (
              <span className="text-xs text-muted">
                {format(new Date(myReview.createdAt), "MMM d, yyyy h:mm aa")}
              </span>
            )}
          </div>
          {myReview.comment && (
            <p className="text-sm whitespace-pre-wrap text-foreground/75">{myReview.comment}</p>
          )}
        </div>
      ) : (
        <>
          <p className="text-sm text-muted">You haven&apos;t reviewed these changes yet.</p>
          <div className="flex">{reviewPopover}</div>
        </>
      )}
    </div>
  ) : null;

  return (
    <Sheet open={isOpen} onOpenChange={onOpenChange}>
      <SheetContent className="@container flex h-full w-full flex-col gap-0 overflow-hidden sm:max-w-8xl">
        <SheetHeader className="border-b">
          <SheetTitle className="flex items-center gap-2 pr-8">
            Change Request
            {secretApprovalRequestDetails && (
              <span className="text-sm font-normal text-muted">
                #{secretApprovalRequestDetails.slug}
              </span>
            )}
          </SheetTitle>
          {secretApprovalRequestDetails && (
            <div className="flex flex-wrap items-center gap-2">
              {generateCommitText(secretApprovalRequestDetails.commits, isReplicated)}
              <SheetDescription>
                Opened by{" "}
                {committerUser ? (
                  <>
                    {committerUser.firstName} ({committerUser.email})
                  </>
                ) : committerIdentity ? (
                  <>{committerIdentity.name} (Machine Identity)</>
                ) : (
                  "Deleted User"
                )}
              </SheetDescription>
            </div>
          )}
        </SheetHeader>

        {isLoading ? (
          <div className="flex thin-scrollbar flex-1 flex-col gap-4 overflow-y-auto p-4">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : !secretApprovalRequestDetails ? (
          <div className="flex flex-1 items-center justify-center p-4">
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>Failed to load change request</EmptyTitle>
                <EmptyDescription>Please close this panel and try again.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto @4xl:flex-row @4xl:overflow-hidden">
            <div className="flex thin-scrollbar w-full shrink-0 flex-col gap-6 border-b border-border p-4 @4xl:w-96 @4xl:overflow-y-auto @4xl:border-r @4xl:border-b-0">
              <DetailGroup className="shrink-0">
                <Detail>
                  <DetailLabel>Status</DetailLabel>
                  <DetailValue>
                    {" "}
                    {hasMerged ? (
                      <span className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="success">
                          <GitMergeIcon />
                          Merged
                        </Badge>
                        {secretApprovalRequestDetails.bypassReason && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span>
                                <Badge variant="warning">
                                  <ShieldAlertIcon />
                                  Bypassed
                                </Badge>
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>Merged without the required approvals.</TooltipContent>
                          </Tooltip>
                        )}
                      </span>
                    ) : secretApprovalRequestDetails.status === "close" ? (
                      <Badge variant="danger">
                        <GitPullRequestClosedIcon />
                        Closed
                      </Badge>
                    ) : (
                      <Badge variant="info">
                        <GitPullRequestIcon />
                        Open
                      </Badge>
                    )}
                  </DetailValue>
                </Detail>
                <Detail>
                  <DetailLabel>Environment</DetailLabel>
                  <DetailValue>{environmentName}</DetailValue>
                </Detail>
                <Detail>
                  <DetailLabel>Secret Path</DetailLabel>
                  <TruncatedSecretPath
                    value={
                      secretApprovalRequestDetails.isReplicated
                        ? approvalSecretPath
                        : formatReservedPaths(secretApprovalRequestDetails.secretPath)
                    }
                  />
                </Detail>
                {secretApprovalRequestDetails.commitMessage && (
                  <Detail>
                    <DetailLabel>Message</DetailLabel>
                    <DetailValue className="break-words whitespace-pre-wrap">
                      {secretApprovalRequestDetails.commitMessage}
                    </DetailValue>
                  </Detail>
                )}
                {(isAutoApproved || hasFailedAutoApproval) && (
                  <Detail>
                    <DetailLabel>Auto-approval</DetailLabel>
                    <DetailValue>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span>
                            {isAutoApproved ? (
                              <Badge variant="success">
                                <ZapIcon />
                                Approved
                              </Badge>
                            ) : (
                              <Badge variant="danger">
                                <BanIcon />
                                Not approved
                              </Badge>
                            )}
                          </span>
                        </TooltipTrigger>
                        <TooltipContent className="max-w-xs break-words">
                          {isAutoApproved
                            ? "An auto-approval rule approved this request."
                            : "No auto-approval rule approved this request. It needs a review from its approvers."}
                        </TooltipContent>
                      </Tooltip>
                    </DetailValue>
                  </Detail>
                )}
              </DetailGroup>

              {canSubmitAutoApproval && (
                <Card ref={autoApprovalCardRef} className="shrink-0">
                  <CardHeader>
                    <CardTitle>
                      <ZapIcon className="size-4 text-warning" />
                      Auto-approve
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <InfoIcon className="size-3.5 text-muted" />
                        </TooltipTrigger>
                        <TooltipContent className="max-w-xs">
                          The request is checked once. It has to meet every requirement of one of
                          the policy&apos;s auto-approval rules, or it needs a review from its
                          approvers.
                        </TooltipContent>
                      </Tooltip>
                    </CardTitle>
                    <CardDescription>
                      {isAutoApprovalInputRequired &&
                        `This request can be approved automatically. Provide ${autoApprovalInputLabels} to skip the review.`}
                      {!isAutoApprovalInputRequired &&
                        autoApprovalInputs.length > 0 &&
                        `This request can be approved automatically. Provide ${autoApprovalInputLabels} if you have ${autoApprovalInputsRequiredTogether ? "them" : "one"}, then check the policy's rules.`}
                      {!isAutoApprovalInputRequired &&
                        autoApprovalInputs.length === 0 &&
                        "This request can be approved automatically. Check the policy's rules to skip the review."}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="flex flex-col gap-3">
                    {autoApprovalInputs.length > 0 && (
                      <AutoApprovalRequestInputs
                        inputs={autoApprovalInputs}
                        values={autoApprovalValues}
                        onChange={setAutoApprovalValues}
                        description={null}
                        isOptional={
                          !isAutoApprovalInputRequired || !autoApprovalInputsRequiredTogether
                        }
                      />
                    )}
                    <Button
                      variant="project"
                      isFullWidth
                      isPending={isSubmittingAutoApproval}
                      isDisabled={!canSubmitAutoApprovalInputs}
                      onClick={handleSubmitAutoApproval}
                    >
                      Auto-approve
                    </Button>
                  </CardContent>
                </Card>
              )}

              {autoApproval && (
                <div className="flex shrink-0 flex-col gap-2">
                  <span className="text-sm font-medium text-foreground">Auto-approval status</span>
                  <AutoApprovalResults outcome={autoApproval} />
                </div>
              )}

              {reviewerRows.length > 0 && (
                <div className="flex shrink-0 flex-col gap-2">
                  <span className="text-sm font-medium text-foreground">Reviewers</span>
                  <ItemGroup className="gap-0 rounded-lg border border-border bg-container">
                    {reviewerRows.map((row, index) => {
                      const reviewer = reviewedUsers?.[row.userId];
                      const displayName =
                        [row.firstName, row.lastName].filter(Boolean).join(" ") || row.email;
                      return (
                        <Fragment key={`reviewer-${row.userId}`}>
                          {index > 0 && <ItemSeparator className="m-0" />}
                          <Item className="rounded-none border-0">
                            <ItemContent className="min-w-0">
                              <div
                                className={cn(
                                  "flex items-center gap-1.5 text-sm",
                                  !row.isOrgMembershipActive && "opacity-50"
                                )}
                              >
                                <span className="truncate text-foreground">{displayName}</span>
                                {row.isRequired && <span className="text-danger">*</span>}
                                {!row.isOrgMembershipActive && (
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <UserXIcon className="size-3.5 shrink-0 text-muted" />
                                    </TooltipTrigger>
                                    <TooltipContent>
                                      This user has been deactivated and no longer has an active
                                      organization membership.
                                    </TooltipContent>
                                  </Tooltip>
                                )}
                              </div>
                            </ItemContent>
                            <ItemActions>
                              {reviewer?.comment && (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <MessageSquareIcon className="size-3.5 text-muted" />
                                  </TooltipTrigger>
                                  <TooltipContent className="max-w-sm break-words">
                                    {reviewer.comment}
                                  </TooltipContent>
                                </Tooltip>
                              )}
                              {reviewer ? (
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <span>{getReviewStatusBadge(reviewer.status)}</span>
                                  </TooltipTrigger>
                                  <TooltipContent>
                                    Reviewed{" "}
                                    {format(new Date(reviewer.createdAt), "MMM d, yyyy h:mm aa")}
                                  </TooltipContent>
                                </Tooltip>
                              ) : isAutoApproved ? (
                                <Badge variant="neutral">Not needed</Badge>
                              ) : (
                                getReviewStatusBadge(undefined)
                              )}
                            </ItemActions>
                          </Item>
                        </Fragment>
                      );
                    })}
                  </ItemGroup>
                </div>
              )}
              {reviewControls}
            </div>

            <div className="flex thin-scrollbar flex-none flex-col gap-4 overflow-visible p-4 @4xl:min-h-0 @4xl:flex-1 @4xl:overflow-y-auto">
              {changesStatusAlert && (
                <Alert variant={changesStatusAlert.variant}>
                  {changesStatusAlert.icon}
                  <AlertTitle>{changesStatusAlert.title}</AlertTitle>
                </Alert>
              )}

              <div>
                <div className="mb-3 flex items-center gap-2 border-b border-border pb-2">
                  <KeyRoundIcon className="size-4 text-accent" />
                  <span className="flex-1 text-xs font-semibold tracking-wider text-accent uppercase">
                    Secrets
                  </span>
                  <Badge variant="neutral">{secretApprovalRequestDetails.commits.length}</Badge>
                </div>
                <div className="space-y-2">
                  {secretApprovalRequestDetails.commits.map(
                    ({ op, secretVersion, secret, ...newVersion }, index) => (
                      <SecretApprovalRequestChangeItem
                        op={op}
                        conflicts={secretApprovalRequestDetails.conflicts}
                        hasMerged={hasMerged}
                        secretVersion={secretVersion}
                        presentSecretVersionNumber={secret?.version || 0}
                        newVersion={newVersion}
                        key={`${op}-${index + 1}-${secretVersion?.id}`}
                      />
                    )
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {secretApprovalRequestDetails && (
          <SheetFooter className="flex-col border-t">
            <SecretApprovalRequestAction
              canApprove={canApprove}
              isCommitter={isCommitter}
              isBypasser={isBypasser}
              approvalRequestId={secretApprovalRequestDetails.id}
              hasMerged={hasMerged}
              approvals={secretApprovalRequestDetails.policy.approvals || 0}
              status={secretApprovalRequestDetails.status}
              isMergable={isMergable}
              isAutoApproved={isAutoApproved}
              statusChangeByEmail={secretApprovalRequestDetails.statusChangedByUser?.email}
              enforcementLevel={secretApprovalRequestDetails.policy.enforcementLevel}
              bypassReason={secretApprovalRequestDetails.bypassReason}
              environment={secretApprovalRequestDetails.environment}
              secretPath={secretApprovalRequestDetails.secretPath}
              isImportPinRequest={Boolean(secretApprovalRequestDetails.secretImportId)}
            />
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
};
