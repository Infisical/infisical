import {
  ComponentProps,
  FormEvent,
  Fragment,
  ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState
} from "react";
import {
  Controller,
  FieldErrors,
  FieldPath,
  FormProvider,
  useFieldArray,
  useForm
} from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import slugify from "@sindresorhus/slugify";
import axios from "axios";
import {
  CircleAlertIcon,
  GripVerticalIcon,
  InfoIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  TriangleAlertIcon
} from "lucide-react";
import { twMerge } from "tailwind-merge";

import { createNotification } from "@app/components/notifications";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
  AlertTitle,
  Badge,
  Button,
  Combobox,
  Detail,
  DetailGroup,
  DetailGroupHeader,
  DetailLabel,
  DetailValue,
  DiscardChangesAlertDialog,
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
  FieldTitle,
  IconButton,
  Input,
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemMedia,
  ItemSeparator,
  SecretPathInput,
  Separator,
  Sheet,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
  Stepper,
  StepperList,
  StepperStep,
  Tabs,
  TabsList,
  TabsTrigger,
  Toggle,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { ProjectPermissionSub, useProject, useProjectPermission } from "@app/context";
import { ProjectPermissionActions } from "@app/context/ProjectPermissionContext/types";
import { getMemberLabel } from "@app/helpers/members";
import { policyDetails } from "@app/helpers/policies";
import { useDiscardChangesGuard } from "@app/hooks";
import { useCreateSecretApprovalPolicy, useUpdateSecretApprovalPolicy } from "@app/hooks/api";
import {
  useCreateAccessApprovalPolicy,
  useUpdateAccessApprovalPolicy
} from "@app/hooks/api/accessApproval";
import {
  ApproverType,
  BypasserType,
  TAccessApprovalPolicy,
  TApprovalPolicyApproverInput
} from "@app/hooks/api/accessApproval/types";
import {
  ALERT_EVENT_TYPE_LABELS,
  POLICY_ALERT_RESOURCE_TYPES,
  TAlert,
  toChannelInput,
  useCreateAlert,
  useListAlerts,
  useUpdateAlert
} from "@app/hooks/api/alerts";
import {
  ApprovalPolicyScope,
  ApprovalPolicyType,
  ApproverType as AutoApprovalApproverType
} from "@app/hooks/api/approvalPolicies";
import { TDelegatedApprovalPolicyInput } from "@app/hooks/api/delegatedApprovals";
import { TGroupMembership } from "@app/hooks/api/groups/types";
import { EnforcementLevel, PolicyType } from "@app/hooks/api/policies/enums";
import { onRequestError } from "@app/hooks/api/reactQuery";
import { fetchSecretApprovalPolicyImports } from "@app/hooks/api/secretApproval";
import {
  TSecretApprovalPolicy,
  TSecretApprovalPolicyImport
} from "@app/hooks/api/secretApproval/types";
import { ApiErrorTypes } from "@app/hooks/api/types";
import { TWorkspaceUser } from "@app/hooks/api/users/types";
import { AutoApprovalBuilder } from "@app/pages/pam/components/auto-approval/AutoApprovalBuilder";
import {
  isRuleComplete,
  serializeAutoApprovalDraft,
  TAutoApprovalDraft,
  toAutoApprovalConfig,
  toAutoApprovalDraft,
  toRequesterCheckValue,
  TRequesterCheckOptions
} from "@app/pages/pam/components/auto-approval/autoApprovalDraft";
import {
  TAutoApprovalSource,
  useAutoApprovalCatalog
} from "@app/pages/pam/components/auto-approval/autoApprovalSource";
import { DEFAULT_ALERT_NAMES, describeChannel } from "@app/views/Alerts";

import {
  approvalPolicyFormSchema,
  isValidMemberEmail,
  needsAlertWrite,
  serializeAlertChannels,
  TApprovalPolicyFormSchema,
  TPolicyAlertForm
} from "./approvalPolicyFormSchema";
import { groupApproversBySequence } from "./approvalPolicyRowUtils";
import { ApproverOption, ApproverOptionData } from "./ApproverOption";
import { DelegatedApprovalFields } from "./DelegatedApprovalFields";
import { buildNewPolicyAlerts, buildPolicyAlerts, PolicyAlertsFields } from "./PolicyAlertsFields";

const getApproverOptionValue = (option: ApproverOptionData) =>
  `${option.type}-${option.id ?? option.username ?? ""}`;

const getApproverOptionLabel = (option: ApproverOptionData) =>
  option.name ?? option.username ?? option.id ?? "Unknown approver";

const renderApproverOption = (option: ApproverOptionData) => (
  <ApproverOption option={option} label={getApproverOptionLabel(option)} />
);

const getApproverOptionKeywords = (option: ApproverOptionData) =>
  [option.name, option.memberEmail, option.username, option.id].filter((value): value is string =>
    Boolean(value)
  );

const MEMBER_EMAIL_HINT = "Enter an exact project member email address.";

const getManualMemberOption = (
  email: string,
  type: ApproverType.User | BypasserType.User
): ApproverOptionData => {
  const username = email.trim().toLowerCase();
  return { type, username, name: username };
};

const canAddMemberEmail = (input: string, options: readonly ApproverOptionData[]) => {
  const username = input.trim().toLowerCase();
  if (!isValidMemberEmail(username)) return false;

  return !options.some((option) =>
    [option.username, option.memberEmail].some((value) => value?.toLowerCase() === username)
  );
};

const formatMemberEmailCreateLabel = (input: string, options: readonly ApproverOptionData[]) => {
  if (!isValidMemberEmail(input.trim().toLowerCase())) return MEMBER_EMAIL_HINT;
  if (!canAddMemberEmail(input, options)) return "Member already listed";
  return `Use member email “${input.trim()}”`;
};

const hasOptionId = (option: ApproverOptionData): option is ApproverOptionData & { id: string } =>
  Boolean(option.id);

const getEmptyApprovalStep = () => ({ approvals: 1, user: [], group: [] });

const withFallbackApprovalStep = <T,>(steps: T[]) =>
  steps.length ? steps : [getEmptyApprovalStep()];

const hasAutoApproval = (draft: TAutoApprovalDraft) =>
  draft.inputs.length > 0 || draft.rules.length > 0;

const toDelegatedApprovalInput = (
  delegatedApproval: TApprovalPolicyFormSchema["delegatedApproval"]
): TDelegatedApprovalPolicyInput | undefined =>
  delegatedApproval?.type && delegatedApproval.connectionId
    ? { type: delegatedApproval.type, connectionId: delegatedApproval.connectionId }
    : undefined;

type TFormStep = {
  key: "scope" | "approvers" | "settings" | "alerts" | "review";
  name: string;
  description: string;
  title: string;
  subtitle: string;
  fields: FieldPath<TApprovalPolicyFormSchema>[];
};

const FORM_STEPS: TFormStep[] = [
  {
    key: "scope",
    name: "Scope",
    description: "Type, environments and path",
    title: "Policy Scope",
    subtitle: "Choose the kind of policy and the secrets it covers.",
    fields: ["policyType", "name", "secretPath", "environments"]
  },
  {
    key: "approvers",
    name: "Approvers",
    description: "Who reviews requests",
    title: "Approval Process",
    subtitle: "Choose who approves requests under this policy and how many approvals they need.",
    fields: [
      "approvals",
      "isDelegated",
      "delegatedApproval",
      "userApprovers",
      "groupApprovers",
      "sequenceApprovers"
    ]
  },
  {
    key: "settings",
    name: "Settings",
    description: "Bypass and request rules",
    title: "Policy Settings",
    subtitle: "Choose who can bypass approval and how requests are handled.",
    fields: [
      "maxTimePeriod",
      "requestExpirationTime",
      "requireJustification",
      "allowedSelfApprovals",
      "enforceOnSecretImports",
      "bypassForMachineIdentities",
      "enforcementLevel",
      "userBypassers",
      "groupBypassers"
    ]
  },
  {
    key: "alerts",
    name: "Alerts",
    description: "Optional notifications",
    title: "Set Up Alerts",
    subtitle: "Choose which events send a notice, and where.",
    fields: ["alerts"]
  },
  {
    key: "review",
    name: "Review",
    description: "Confirm",
    title: "Review and Create",
    subtitle: "Double-check everything before creating the policy.",
    fields: []
  }
];

const EDIT_STEPS = FORM_STEPS.filter((step) => step.key !== "review");

const ReviewGroup = ({ title, children }: { title: string; children: ReactNode }) => (
  <DetailGroup>
    <DetailGroupHeader className="border-b border-border pb-2">{title}</DetailGroupHeader>
    <div className="flex flex-wrap gap-x-8 gap-y-4">{children}</div>
  </DetailGroup>
);

const ReviewDetail = ({ label, children }: { label: string; children: ReactNode }) => (
  <Detail>
    <DetailLabel>{label}</DetailLabel>
    <DetailValue>{children}</DetailValue>
  </Detail>
);

const onOff = (on?: boolean) => (on ? "On" : "Off");

type Props = {
  isOpen?: boolean;
  initialPolicyType?: PolicyType;
  onToggle: (isOpen: boolean) => void;
  members?: TWorkspaceUser[];
  groups?: TGroupMembership[];
  projectId: string;
  projectSlug: string;
  editValues?: TAccessApprovalPolicy;
  hasApproverOptionsError: boolean;
  isRetryingApproverOptions: boolean;
  onRetryApproverOptions: () => void;
};

const Form = ({
  onToggle,
  members = [],
  groups = [],
  projectId,
  projectSlug,
  editValues,
  initialPolicyType,
  isEditMode,
  onDirtyChange,
  onSubmittingChange,
  onRequestClose,
  hasApproverOptionsError,
  isRetryingApproverOptions,
  onRetryApproverOptions,
  savedAlerts,
  isAlertsUnavailable
}: Props & {
  isEditMode: boolean;
  onDirtyChange: (isDirty: boolean) => void;
  onSubmittingChange: (isSubmitting: boolean) => void;
  onRequestClose: () => void;
  savedAlerts?: TAlert[];
  isAlertsUnavailable?: boolean;
}) => {
  const [draggedItem, setDraggedItem] = useState<number | null>(null);
  const [directImports, setDirectImports] = useState<TSecretApprovalPolicyImport[] | null>(null);
  const [dragOverItem, setDragOverItem] = useState<number | null>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const steps = isEditMode ? EDIT_STEPS : FORM_STEPS;
  const stepKey = steps[stepIndex].key;
  const canSubmit = isEditMode || stepKey === "review";
  const canGoBack = !isEditMode && stepIndex > 0;
  const { permission } = useProjectPermission();
  // Someone who can't edit policies can't save their alerts, so a new policy starts without any rather than failing.
  const newPolicyAlerts = (policyType: PolicyType, isDelegated?: boolean) =>
    permission.can(ProjectPermissionActions.Edit, ProjectPermissionSub.SecretApproval)
      ? buildNewPolicyAlerts(policyType, projectId, isDelegated)
      : buildPolicyAlerts(policyType);
  // Fixed at open, so a later refetch can't change what a save compares against.
  const [initialAlerts] = useState(() =>
    editValues
      ? buildPolicyAlerts(editValues.policyType, savedAlerts)
      : newPolicyAlerts(initialPolicyType ?? PolicyType.ChangePolicy)
  );
  const editFormValues = useMemo<TApprovalPolicyFormSchema | undefined>(
    () =>
      editValues
        ? ({
            ...editValues,
            environments: editValues.environments,
            userApprovers:
              editValues.approvers
                ?.filter((approver) => approver.type === ApproverType.User)
                .map(({ id, type, name, isOrgMembershipActive }) => ({
                  id,
                  type: type as ApproverType.User,
                  name,
                  isOrgMembershipActive
                })) || [],
            groupApprovers:
              editValues.approvers
                ?.filter((approver) => approver.type === ApproverType.Group)
                .map(({ id, type, name }) => ({
                  id,
                  type: type as ApproverType.Group,
                  name
                })) || [],
            userBypassers:
              editValues.bypassers
                ?.filter((bypasser) => bypasser.type === BypasserType.User)
                .map(({ id, type }) => ({ id, type: type as BypasserType.User })) || [],
            groupBypassers:
              editValues.bypassers
                ?.filter((bypasser) => bypasser.type === BypasserType.Group)
                .map(({ id, type }) => ({ id, type: type as BypasserType.Group })) || [],
            approvals: editValues.approvals,
            allowedSelfApprovals: editValues.allowedSelfApprovals,
            bypassForMachineIdentities: editValues.bypassForMachineIdentities ?? true,
            enforceOnSecretImports: editValues.enforceOnSecretImports ?? false,
            maxTimePeriod: editValues.maxTimePeriod,
            requestExpirationTime: editValues.requestExpirationTime,
            requireJustification: editValues.requireJustification ?? false,
            sequenceApprovers: withFallbackApprovalStep(
              groupApproversBySequence(editValues.approvers, editValues.approvals)
            ),
            isDelegated: Boolean(editValues.delegatedApproval),
            delegatedApproval: editValues.delegatedApproval ?? {},
            alerts: initialAlerts
          } as TApprovalPolicyFormSchema)
        : undefined,
    [editValues, initialAlerts]
  );
  const formMethods = useForm<TApprovalPolicyFormSchema>({
    resolver: zodResolver(approvalPolicyFormSchema),
    values: editFormValues,
    defaultValues: !editValues
      ? {
          policyType: initialPolicyType ?? PolicyType.ChangePolicy,
          secretPath: "/",
          sequenceApprovers: [{ approvals: 1 }],
          isDelegated: false,
          alerts: initialAlerts
        }
      : undefined,
    // Steps validate with trigger(), which doesn't mark the form submitted, so without this a corrected
    // field would keep its error until Continue is pressed again.
    mode: isEditMode ? "onSubmit" : "onChange"
  });
  const {
    control,
    handleSubmit,
    watch,
    getValues,
    resetField,
    setError,
    setValue,
    trigger,
    formState: { isDirty, isSubmitting, errors }
  } = formMethods;

  const savedAutoApprovalDraft = useMemo(
    () => toAutoApprovalDraft(editValues?.autoApproval),
    [editValues]
  );
  const isAutoApprovalSaved = hasAutoApproval(savedAutoApprovalDraft);
  const [autoApprovalDraft, setAutoApprovalDraft] = useState(savedAutoApprovalDraft);
  const [isAutoApprovalOn, setIsAutoApprovalOn] = useState(isAutoApprovalSaved);
  const [showAutoApprovalErrors, setShowAutoApprovalErrors] = useState(false);

  useEffect(() => {
    setAutoApprovalDraft(savedAutoApprovalDraft);
    setIsAutoApprovalOn(hasAutoApproval(savedAutoApprovalDraft));
    setShowAutoApprovalErrors(false);
  }, [savedAutoApprovalDraft]);

  const isAutoApprovalDirty =
    isAutoApprovalOn !== isAutoApprovalSaved ||
    (isAutoApprovalOn &&
      serializeAutoApprovalDraft(autoApprovalDraft) !==
        serializeAutoApprovalDraft(savedAutoApprovalDraft));

  useEffect(
    () => onDirtyChange(isDirty || isAutoApprovalDirty),
    [isDirty, isAutoApprovalDirty, onDirtyChange]
  );
  useEffect(() => onSubmittingChange(isSubmitting), [isSubmitting, onSubmittingChange]);

  const sequenceApproversFieldArray = useFieldArray({
    control,
    name: "sequenceApprovers"
  });

  const { currentProject } = useProject();

  const availableEnvironments = currentProject?.environments || [];
  const isAccessPolicyType = watch("policyType") === PolicyType.AccessPolicy;

  const autoApprovalSource = useMemo<TAutoApprovalSource>(
    () => ({
      policyType: ApprovalPolicyType.SecretChange,
      scope: ApprovalPolicyScope.Project,
      scopeId: projectId
    }),
    [projectId]
  );
  const { data: autoApprovalCatalog } = useAutoApprovalCatalog(
    autoApprovalSource,
    !isAccessPolicyType && isAutoApprovalOn
  );

  // An update that leaves autoApproval out keeps the stored rules, and empty lists clear them
  const getAutoApprovalInput = () => {
    if (!isEditMode) {
      return isAutoApprovalOn && hasAutoApproval(autoApprovalDraft)
        ? toAutoApprovalConfig(autoApprovalDraft)
        : undefined;
    }
    if (!isAutoApprovalOn) return isAutoApprovalSaved ? { inputs: [], rules: [] } : undefined;
    return isAutoApprovalDirty ? toAutoApprovalConfig(autoApprovalDraft) : undefined;
  };

  const { mutateAsync: createAccessApprovalPolicy } = useCreateAccessApprovalPolicy();
  const { mutateAsync: updateAccessApprovalPolicy } = useUpdateAccessApprovalPolicy();

  const { mutateAsync: createSecretApprovalPolicy } = useCreateSecretApprovalPolicy();
  const { mutateAsync: updateSecretApprovalPolicy } = useUpdateSecretApprovalPolicy();
  const { mutateAsync: createAlert } = useCreateAlert();
  const { mutateAsync: updateAlert } = useUpdateAlert();

  const enforcementLevel = watch("enforcementLevel");

  const formUserApprovers = watch("userApprovers");
  const formGroupApprovers = watch("groupApprovers");
  const formUserBypassers = watch("userBypassers");
  const formGroupBypassers = watch("groupBypassers");
  const formEnvironments = watch("environments");
  const formPolicyType = watch("policyType");
  const formSecretPath = watch("secretPath");
  const suggestedName =
    isEditMode || !formPolicyType || !formEnvironments?.length
      ? ""
      : slugify(
          [
            policyDetails[formPolicyType].name,
            ...formEnvironments.map((env) => env.slug),
            formSecretPath ?? ""
          ].join(" "),
          { lowercase: true, decamelize: false }
        )
          .slice(0, 255)
          .replace(/-+$/, "");
  const bypasserCount = (formUserBypassers || []).length + (formGroupBypassers || []).length;
  const allowedSelfApprovals = watch("allowedSelfApprovals");
  const isDelegatedMode = isAccessPolicyType && watch("isDelegated");
  const isLegacyApprovalPolicy = Boolean(editValues) && editValues?.delegatedApproval === undefined;

  const getWorkflowDescription = () => {
    if (isLegacyApprovalPolicy)
      return "This policy cannot use an external approval system. Create a new policy to use one.";

    return isDelegatedMode
      ? "Requests under this policy cannot be approved in Infisical."
      : "Requests are reviewed by Infisical approvers in this project.";
  };

  const handleWorkflowChange = (isDelegated: boolean, onChange: (value: boolean) => void) => {
    onChange(isDelegated);

    if (!isDelegated && !sequenceApproversFieldArray.fields.length) {
      sequenceApproversFieldArray.append(getEmptyApprovalStep());
    }
    // A new policy, or one saved as delegated, takes its workflow's default for every event without a saved alert,
    // so a policy switched to Infisical approvers emails them like a new one would. Saved alerts keep what was set.
    if (!isEditMode || editValues?.delegatedApproval) {
      const current = getValues("alerts");
      setValue(
        "alerts",
        newPolicyAlerts(PolicyType.AccessPolicy, isDelegated).map(
          (alert) =>
            current.find((item) => item.saved && item.eventType === alert.eventType) ?? alert
        )
      );
    }
  };

  const saveAlert = (policyId: string, policyType: PolicyType, alert: TPolicyAlertForm) => {
    if (!needsAlertWrite(alert)) return undefined;
    const channels = alert.channels.map(toChannelInput);
    if (!alert.saved) {
      return createAlert({
        name: DEFAULT_ALERT_NAMES[alert.eventType],
        resourceType: POLICY_ALERT_RESOURCE_TYPES[policyType],
        resourceId: policyId,
        eventType: alert.eventType,
        projectId,
        enabled: true,
        condition: null,
        channels
      });
    }
    const hasChannelChanges =
      alert.enabled && serializeAlertChannels(alert.channels) !== alert.saved.channels;
    return updateAlert({
      alertId: alert.saved.alertId,
      enabled: alert.enabled,
      channels: hasChannelChanges ? channels : undefined
    });
  };

  const savePolicyAlerts = async (
    policyId: string,
    policyType: PolicyType,
    alerts: TPolicyAlertForm[]
  ) => {
    try {
      for (const alert of alerts) {
        // One at a time, so a channel the server refuses is reported once rather than once per event.
        // eslint-disable-next-line no-await-in-loop
        await saveAlert(policyId, policyType, alert);
      }
    } catch {
      // The policy is already saved, so the sheet still closes; the global mutation toast says why the alert failed.
    }
  };

  const handleCreatePolicy = async ({
    environments,
    groupApprovers,
    userApprovers,
    groupBypassers,
    userBypassers,
    sequenceApprovers,
    isDelegated,
    delegatedApproval,
    enforceOnSecretImports,
    alerts,
    ...data
  }: TApprovalPolicyFormSchema): Promise<{ changePolicy?: TSecretApprovalPolicy } | undefined> => {
    if (!projectId) return undefined;

    const bypassers = [...userBypassers, ...groupBypassers];
    let changePolicy: TSecretApprovalPolicy | undefined;
    let policyId: string;

    if (data.policyType === PolicyType.ChangePolicy) {
      ({ approval: changePolicy } = await createSecretApprovalPolicy({
        ...data,
        enforceOnSecretImports,
        approvers: [...userApprovers, ...groupApprovers],
        bypassers: bypassers.length > 0 ? bypassers : undefined,
        environments: environments.map((env) => env.slug),
        projectId: currentProject?.id || "",
        autoApproval: getAutoApprovalInput()
      }));
      policyId = changePolicy.id;
    } else if (isDelegated) {
      const { approval } = await createAccessApprovalPolicy({
        ...data,
        enforcementLevel: EnforcementLevel.Hard,
        allowedSelfApprovals: false,
        delegatedApproval: toDelegatedApprovalInput(delegatedApproval),
        environments: environments.map((env) => env.slug),
        projectSlug
      });
      policyId = approval.id;
    } else {
      const { approval } = await createAccessApprovalPolicy({
        ...data,
        approvers: sequenceApprovers?.flatMap((approvers, index) =>
          approvers.user
            .map((el) => ({ ...el, sequence: index + 1 }) as TApprovalPolicyApproverInput)
            .concat(approvers.group.map((el) => ({ ...el, sequence: index + 1 })))
        ),
        approvalsRequired: sequenceApprovers?.map((el, index) => ({
          stepNumber: index + 1,
          numberOfApprovals: el.approvals
        })),
        bypassers: bypassers.length > 0 ? bypassers : undefined,
        environments: environments.map((env) => env.slug),
        projectSlug
      });
      policyId = approval.id;
    }
    createNotification({
      type: "success",
      text: "Successfully created policy"
    });
    await savePolicyAlerts(policyId, data.policyType, alerts);
    return { changePolicy };
  };

  const handleUpdatePolicy = async ({
    environments,
    userApprovers,
    groupApprovers,
    userBypassers,
    groupBypassers,
    sequenceApprovers,
    isDelegated,
    delegatedApproval,
    enforceOnSecretImports,
    alerts,
    ...data
  }: TApprovalPolicyFormSchema): Promise<{ changePolicy?: TSecretApprovalPolicy } | undefined> => {
    if (!projectId || !projectSlug) return undefined;
    if (!editValues?.id) return undefined;

    const bypassers = [...userBypassers, ...groupBypassers];
    let changePolicy: TSecretApprovalPolicy | undefined;

    if (data.policyType === PolicyType.ChangePolicy) {
      ({ approval: changePolicy } = await updateSecretApprovalPolicy({
        id: editValues?.id,
        ...data,
        enforceOnSecretImports,
        approvers: [...userApprovers, ...groupApprovers],
        bypassers: bypassers.length > 0 ? bypassers : undefined,
        projectId: currentProject?.id || "",
        environments: environments.map((env) => env.slug),
        autoApproval: getAutoApprovalInput()
      }));
    } else if (isDelegated) {
      await updateAccessApprovalPolicy({
        id: editValues?.id,
        ...data,
        enforcementLevel: EnforcementLevel.Hard,
        allowedSelfApprovals: false,
        delegatedApproval: toDelegatedApprovalInput(delegatedApproval),
        environments: environments.map((env) => env.slug),
        projectSlug
      });
    } else {
      await updateAccessApprovalPolicy({
        id: editValues?.id,
        ...data,
        approvers: sequenceApprovers?.flatMap((approvers, index) =>
          approvers.user
            .map((el) => ({ ...el, sequence: index + 1 }) as TApprovalPolicyApproverInput)
            .concat(approvers.group.map((el) => ({ ...el, sequence: index + 1 })))
        ),
        approvalsRequired: sequenceApprovers?.map((el, index) => ({
          stepNumber: index + 1,
          numberOfApprovals: el.approvals
        })),
        bypassers: bypassers.length > 0 ? bypassers : undefined,
        environments: environments.map((env) => env.slug),
        delegatedApproval: editValues.delegatedApproval ? null : undefined,
        projectSlug
      });
    }
    createNotification({
      type: "success",
      text: "Successfully updated policy"
    });
    await savePolicyAlerts(editValues.id, data.policyType, alerts);
    return { changePolicy };
  };

  // Imports that still read their source directly are not converted when the policy starts requiring approval
  // for imported secrets, so once it is saved the admin is shown which ones to recreate.
  const showDirectImports = async (policy: TSecretApprovalPolicy) => {
    try {
      const imports = await fetchSecretApprovalPolicyImports({
        policyId: policy.id,
        isReplication: false
      });
      if (!imports.length) return false;
      setDirectImports(imports);
      return true;
    } catch (error) {
      console.error(error);
      createNotification({
        type: "warning",
        text: "The policy was saved, but the imports that ignore it couldn't be listed. Check this path's imports and recreate any that read their source directly."
      });
      return false;
    }
  };

  const hasIncompleteAutoApprovalRules = () =>
    formPolicyType === PolicyType.ChangePolicy &&
    isAutoApprovalOn &&
    autoApprovalDraft.rules.some((rule) => !isRuleComplete(rule, autoApprovalCatalog?.connections));

  const isStepValid = async (index: number) => {
    if (steps[index].key === "settings" && hasIncompleteAutoApprovalRules()) {
      setShowAutoApprovalErrors(true);
      return false;
    }
    return trigger(steps[index].fields);
  };

  const goToStep = async (targetIndex: number) => {
    if (isEditMode || targetIndex < stepIndex) {
      setStepIndex(targetIndex);
      return;
    }
    for (let index = stepIndex; index < targetIndex; index += 1) {
      // In order, so the user lands on the first step that needs fixing.
      // eslint-disable-next-line no-await-in-loop
      if (!(await isStepValid(index))) {
        setStepIndex(index);
        return;
      }
    }
    setStepIndex(targetIndex);
  };

  const handleNext = async (event: FormEvent) => {
    event.preventDefault();
    await goToStep(stepIndex + 1);
  };

  const goToFirstErrorStep = (formErrors: FieldErrors<TApprovalPolicyFormSchema>) => {
    const erroredFields = Object.keys(formErrors);
    const index = steps.findIndex((step) =>
      step.fields.some((field) => erroredFields.includes(field))
    );
    if (index >= 0) setStepIndex(index);
  };

  const handleFormSubmit = async (data: TApprovalPolicyFormSchema) => {
    if (hasIncompleteAutoApprovalRules()) {
      setShowAutoApprovalErrors(true);
      setStepIndex(steps.findIndex((step) => step.key === "settings"));
      createNotification({ type: "error", text: "Finish the auto-approval rules before saving" });
      return;
    }

    let saved: Awaited<ReturnType<typeof handleCreatePolicy>>;
    try {
      saved = isEditMode ? await handleUpdatePolicy(data) : await handleCreatePolicy(data);
    } catch (error) {
      const serverResponse = axios.isAxiosError(error) ? error.response?.data : undefined;
      const message = serverResponse?.message;

      if (
        typeof message === "string" &&
        message.startsWith("A policy for secret path") &&
        message.includes("already exists in environment")
      ) {
        setStepIndex(0);
        setError("secretPath", { type: "server", message }, { shouldFocus: true });
        return;
      }

      if (serverResponse?.error === ApiErrorTypes.BadRequestError) onRequestError(error);
      return;
    }
    if (!saved) return;

    if (saved.changePolicy?.enforceOnSecretImports && (await showDirectImports(saved.changePolicy)))
      return;
    onToggle(false);
  };

  const memberOptions = useMemo<ApproverOptionData[]>(
    () =>
      members.map((member) => ({
        id: member.user.id,
        type: ApproverType.User,
        name: getMemberLabel(member),
        memberEmail: member.user.username,
        isOrgMembershipActive: member.user.isOrgMembershipActive
      })),
    [members]
  );

  const groupOptions = useMemo(
    () =>
      groups?.map(({ group }) => ({
        id: group.id,
        type: ApproverType.Group,
        name: group.name
      })),
    [groups]
  );

  const approverOptions = useMemo<ApproverOptionData[]>(
    () => [...memberOptions, ...(groupOptions ?? [])],
    [memberOptions, groupOptions]
  );

  const requesterOptions = useMemo<TRequesterCheckOptions>(
    () => [
      ...groups.map(({ group }) => ({
        value: toRequesterCheckValue(AutoApprovalApproverType.Group, group.id),
        label: group.name,
        subtitle: "Group",
        kind: AutoApprovalApproverType.Group
      })),
      ...members.map((member) => ({
        value: toRequesterCheckValue(AutoApprovalApproverType.User, member.user.id),
        label: getMemberLabel(member),
        subtitle: member.user.username,
        kind: AutoApprovalApproverType.User
      }))
    ],
    [members, groups]
  );

  const memberById = useMemo(
    () => new Map(members.map((member) => [member.user.id, member] as const)),
    [members]
  );

  const groupById = useMemo(
    () => new Map(groups.map(({ group }) => [group.id, group] as const)),
    [groups]
  );

  // policies only return ids for groups (and for change policy approvers), so labels have to be
  // resolved against the loaded project members and groups
  const resolveApproverOption = useCallback(
    (option: ApproverOptionData): ApproverOptionData => {
      if (!option.id) return option;

      if (option.type === ApproverType.Group) {
        const group = groupById.get(option.id);
        return group ? { ...option, name: group.name } : option;
      }

      const member = memberById.get(option.id);
      return member
        ? {
            ...option,
            name: getMemberLabel(member),
            memberEmail: member.user.username,
            isOrgMembershipActive: member.user.isOrgMembershipActive
          }
        : option;
    },
    [memberById, groupById]
  );

  const splitSelectedApprovers = (selected: readonly ApproverOptionData[]) => ({
    users: selected
      .filter((option) => option.type === ApproverType.User)
      .map((option) => ({
        type: ApproverType.User as const,
        id: option.id,
        username: option.username,
        name: option.name,
        isOrgMembershipActive: option.isOrgMembershipActive
      })),
    groups: selected
      .filter((option) => option.type === ApproverType.Group)
      .filter(hasOptionId)
      .map((option) => ({
        type: ApproverType.Group as const,
        id: option.id,
        name: option.name
      }))
  });

  const bypasserMemberOptions = useMemo(
    () =>
      members.map((member) => ({
        id: member.user.id,
        type: BypasserType.User,
        name: getMemberLabel(member),
        memberEmail: member.user.username,
        isOrgMembershipActive: member.user.isOrgMembershipActive
      })),
    [members]
  );

  const bypasserGroupOptions = useMemo(
    () =>
      groups?.map(({ group }) => ({
        id: group.id,
        type: BypasserType.Group,
        name: group.name
      })),
    [groups]
  );

  const bypasserOptions = useMemo<ApproverOptionData[]>(
    () => [...bypasserMemberOptions, ...(bypasserGroupOptions ?? [])],
    [bypasserMemberOptions, bypasserGroupOptions]
  );

  const splitSelectedBypassers = (selected: readonly ApproverOptionData[]) => ({
    users: selected
      .filter((option) => option.type === BypasserType.User)
      .map((option) => ({
        type: BypasserType.User as const,
        id: option.id,
        username: option.username,
        name: option.name,
        isOrgMembershipActive: option.isOrgMembershipActive
      })),
    groups: selected
      .filter((option) => option.type === BypasserType.Group)
      .filter(hasOptionId)
      .map((option) => ({
        type: BypasserType.Group as const,
        id: option.id,
        name: option.name
      }))
  });

  const selectedPolicyApprovers: ApproverOptionData[] = [
    ...(formUserApprovers ?? []),
    ...(formGroupApprovers ?? [])
  ].map(resolveApproverOption);
  const updatePolicyApprovers = (newValue: readonly ApproverOptionData[]) => {
    const { users, groups: selectedGroups } = splitSelectedApprovers(newValue);
    setValue("userApprovers", users, { shouldDirty: true });
    setValue("groupApprovers", selectedGroups, { shouldDirty: true });
    trigger(["userApprovers", "groupApprovers"]);
  };

  const selectedPolicyBypassers: ApproverOptionData[] = [
    ...(formUserBypassers ?? []),
    ...(formGroupBypassers ?? [])
  ].map(resolveApproverOption);
  const updatePolicyBypassers = (newValue: readonly ApproverOptionData[]) => {
    const { users, groups: selectedGroups } = splitSelectedBypassers(newValue);
    setValue("userBypassers", users, { shouldDirty: true });
    setValue("groupBypassers", selectedGroups, { shouldDirty: true });
    trigger(["userBypassers", "groupBypassers"]);
  };

  const handleDragStart = (_: React.DragEvent, index: number) => {
    setDraggedItem(index);
  };

  const handleDragOver = (e: React.DragEvent, index: number) => {
    e.preventDefault();
    setDragOverItem(index);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();

    if (draggedItem === null || dragOverItem === null || draggedItem === dragOverItem) {
      setDraggedItem(null);
      setDragOverItem(null);
      return;
    }

    sequenceApproversFieldArray.move(draggedItem, dragOverItem);

    setDraggedItem(null);
    setDragOverItem(null);
  };

  const handleDragEnd = () => {
    setDraggedItem(null);
    setDragOverItem(null);
  };

  const handleReorderKeyDown = (event: React.KeyboardEvent, index: number) => {
    if (event.key === "ArrowUp" && index > 0) {
      event.preventDefault();
      sequenceApproversFieldArray.move(index, index - 1);
    }

    if (event.key === "ArrowDown" && index < sequenceApproversFieldArray.fields.length - 1) {
      event.preventDefault();
      sequenceApproversFieldArray.move(index, index + 1);
    }
  };

  const getStepApprovers = (index: number): ApproverOptionData[] =>
    [
      ...(watch(`sequenceApprovers.${index}.user`) ?? []),
      ...(watch(`sequenceApprovers.${index}.group`) ?? [])
    ].map(resolveApproverOption);

  const renderApproverSelect = (index: number) => {
    const selectedOptions = getStepApprovers(index);
    const updateSelectedOptions = (newValue: readonly ApproverOptionData[]) => {
      const { users, groups: selectedGroups } = splitSelectedApprovers(newValue);
      setValue(`sequenceApprovers.${index}.user`, users, {
        shouldDirty: true,
        shouldValidate: true
      });
      setValue(`sequenceApprovers.${index}.group`, selectedGroups, { shouldDirty: true });
      trigger([`sequenceApprovers.${index}.user`, `sequenceApprovers.${index}.group`]);
    };

    return (
      <Combobox
        multiple
        aria-label={`Approvers for step ${index + 1}`}
        placeholder="Select approvers or enter a member email..."
        options={approverOptions}
        getOptionValue={getApproverOptionValue}
        getOptionLabel={getApproverOptionLabel}
        getOptionKeywords={getApproverOptionKeywords}
        renderOption={renderApproverOption}
        isOptionDisabled={(option) =>
          option.type === ApproverType.User && option.isOrgMembershipActive === false
        }
        value={selectedOptions}
        onValueChange={updateSelectedOptions}
        creation={{
          isValid: (input, { options, selectedOptions: selected }) =>
            canAddMemberEmail(input, [...selected, ...options]),
          isDuplicate: () => false,
          formatLabel: (input) =>
            formatMemberEmailCreateLabel(input, [...selectedOptions, ...approverOptions]),
          emptyLabel: MEMBER_EMAIL_HINT,
          onCreate: (input) =>
            updateSelectedOptions([
              ...selectedOptions,
              getManualMemberOption(input, ApproverType.User)
            ])
        }}
        isError={Boolean(
          errors.sequenceApprovers?.[index]?.user || errors.sequenceApprovers?.[index]?.group
        )}
      />
    );
  };

  const renderMinApprovals = (index: number, inputClassName: string) => (
    <Controller
      control={control}
      name={`sequenceApprovers.${index}.approvals` as const}
      defaultValue={1}
      render={({ field }) => (
        <>
          <Input
            {...field}
            type="number"
            min={1}
            className={inputClassName}
            isError={Boolean(errors.sequenceApprovers?.[index]?.approvals)}
            onChange={(val) => field.onChange(parseInt(val.target.value, 10))}
          />
          <FieldError errors={[errors.sequenceApprovers?.[index]?.approvals]} />
        </>
      )}
    />
  );

  const requireJustificationField = (
    <Controller
      control={control}
      name="requireJustification"
      render={({ field: { value, onChange } }) => (
        <Field orientation="horizontal">
          <FieldContent>
            <FieldTitle>Require Justification</FieldTitle>
            <FieldDescription>
              Requesters must add a justification explaining why they need access
            </FieldDescription>
          </FieldContent>
          <Toggle
            id="require-justification"
            aria-label="Require justification"
            variant="project"
            checked={value ?? false}
            onCheckedChange={onChange}
          />
        </Field>
      )}
    />
  );

  const submitLabel = isEditMode ? "Update Policy" : "Add Policy";
  const reviewAlerts = getValues("alerts").filter((alert) => alert.enabled);

  return (
    <FormProvider {...formMethods}>
      <form
        onSubmit={canSubmit ? handleSubmit(handleFormSubmit, goToFirstErrorStep) : handleNext}
        className="flex flex-1 flex-col overflow-hidden"
      >
        <div className="flex min-h-0 flex-1">
          <aside className="flex w-60 shrink-0 flex-col border-r border-border px-5 py-6">
            <p className="mb-5 text-[11px] font-medium tracking-wider text-muted uppercase">
              {isEditMode ? "Sections" : "Setup steps"}
            </p>
            <Stepper
              activeStep={stepIndex}
              orientation="vertical"
              onStepChange={goToStep}
              nonLinear
            >
              <StepperList>
                {steps.map((step, index) => (
                  <StepperStep
                    key={step.key}
                    index={index}
                    title={step.name}
                    description={step.description}
                  />
                ))}
              </StepperList>
            </Stepper>
          </aside>
          <div className="relative flex thin-scrollbar flex-1 flex-col gap-4 overflow-y-auto px-8 py-6">
            <div>
              <h2 className="text-lg font-normal text-foreground">{steps[stepIndex].title}</h2>
              <p className="mt-1 text-sm text-muted">{steps[stepIndex].subtitle}</p>
            </div>
            {hasApproverOptionsError && (stepKey === "approvers" || stepKey === "settings") && (
              <Alert variant="danger">
                <CircleAlertIcon />
                <AlertTitle>Could not load all approver suggestions</AlertTitle>
                <AlertDescription>
                  <span>You can enter exact project member emails or retry.</span>
                  <Button
                    size="xs"
                    variant="danger"
                    type="button"
                    isPending={isRetryingApproverOptions}
                    isDisabled={isRetryingApproverOptions}
                    onClick={onRetryApproverOptions}
                  >
                    <RefreshCwIcon />
                    Retry
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            {stepKey === "scope" && (
              <>
                <Controller
                  control={control}
                  name="policyType"
                  defaultValue={initialPolicyType ?? PolicyType.ChangePolicy}
                  render={({ field: { value, onChange }, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel>
                        Policy Type
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <InfoIcon />
                          </TooltipTrigger>
                          <TooltipContent className="max-w-sm">
                            Change policies govern secret changes within a given environment and
                            secret path. Access policies allow underprivileged users to request
                            access to an environment and secret path.
                          </TooltipContent>
                        </Tooltip>
                      </FieldLabel>
                      <FieldContent>
                        <Combobox
                          modal
                          isClearable={false}
                          aria-label="Policy type"
                          options={Object.values(PolicyType)}
                          value={value ?? null}
                          onValueChange={(policyType) => {
                            onChange(policyType);
                            resetField("secretPath");
                            setValue(
                              "alerts",
                              newPolicyAlerts(policyType, getValues("isDelegated"))
                            );
                          }}
                          getOptionValue={(policyType) => policyType}
                          getOptionLabel={(policyType) => policyDetails[policyType].name}
                          placeholder="Select policy type"
                          searchPlaceholder="Search policy types..."
                          searchAriaLabel="Search policy types"
                          isDisabled={isEditMode}
                          isError={Boolean(error)}
                        />
                        <FieldError errors={[error]} />
                      </FieldContent>
                    </Field>
                  )}
                />
                <Controller
                  control={control}
                  name="name"
                  render={({ field, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel>Policy Name</FieldLabel>
                      <FieldContent>
                        <Input
                          {...field}
                          value={field.value || ""}
                          placeholder="e.g. Production Approvals"
                          suggestedValue={suggestedName}
                          isError={Boolean(error)}
                          autoComplete="off"
                          name="policy-name"
                        />
                        <FieldError errors={[error]} />
                      </FieldContent>
                    </Field>
                  )}
                />
                <Controller
                  control={control}
                  name="environments"
                  render={({ field: { value, onChange }, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel>Environments</FieldLabel>
                      <FieldContent>
                        <Combobox
                          multiple
                          modal
                          aria-label="Environments"
                          value={value}
                          onValueChange={onChange}
                          placeholder="Select environments..."
                          searchPlaceholder="Search environments..."
                          searchAriaLabel="Search environments"
                          options={availableEnvironments}
                          getOptionValue={(option) => option.slug}
                          getOptionLabel={(option) => option.name}
                          isError={Boolean(error)}
                        />
                        <FieldError errors={[error]} />
                      </FieldContent>
                    </Field>
                  )}
                />
                <Controller
                  control={control}
                  name="secretPath"
                  defaultValue="/"
                  render={({ field, fieldState: { error } }) => (
                    <Field>
                      <FieldLabel>
                        Secret Path
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <InfoIcon />
                          </TooltipTrigger>
                          <TooltipContent className="max-w-sm">
                            Secret paths support glob patterns. Use * to match a single level and **
                            to match all nested levels. Example: /** matches all paths, /services/*
                            matches immediate children.
                          </TooltipContent>
                        </Tooltip>
                      </FieldLabel>
                      <FieldContent>
                        <SecretPathInput
                          name={field.name}
                          onBlur={field.onBlur}
                          value={field.value || ""}
                          onChange={field.onChange}
                          environment={formEnvironments?.[0]?.slug || ""}
                          isError={Boolean(error)}
                        />
                        <FieldError errors={[error]} />
                      </FieldContent>
                    </Field>
                  )}
                />
              </>
            )}
            {isAccessPolicyType && stepKey === "settings" && (
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(12rem,100%),1fr))] items-start gap-3">
                <Controller
                  control={control}
                  name="maxTimePeriod"
                  render={({ field, fieldState: { error } }) => (
                    <Field className="flex-1">
                      <FieldLabel>
                        Max. Time Period
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <InfoIcon />
                          </TooltipTrigger>
                          <TooltipContent className="max-w-sm">
                            The maximum amount of time someone can request access for. Ex: 1h, 3w,
                            30d
                          </TooltipContent>
                        </Tooltip>
                      </FieldLabel>
                      <FieldContent>
                        <Input
                          {...field}
                          value={field.value || ""}
                          placeholder="permanent"
                          isError={Boolean(error)}
                        />
                        <FieldError errors={[error]} />
                      </FieldContent>
                    </Field>
                  )}
                />
                <Controller
                  control={control}
                  name="requestExpirationTime"
                  render={({ field, fieldState: { error } }) => (
                    <Field className="flex-1">
                      <FieldLabel>
                        Request Expiration
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <InfoIcon />
                          </TooltipTrigger>
                          <TooltipContent className="max-w-sm">
                            Time before unapproved requests expire. Ex: 1h, 3d, 72h
                          </TooltipContent>
                        </Tooltip>
                      </FieldLabel>
                      <FieldContent>
                        <Input
                          {...field}
                          value={field.value || ""}
                          placeholder="never expires"
                          isError={Boolean(error)}
                        />
                        <FieldError errors={[error]} />
                      </FieldContent>
                    </Field>
                  )}
                />
              </div>
            )}
            {isAccessPolicyType && stepKey === "approvers" && (
              <div className="flex flex-col gap-3">
                <div>
                  <p className="text-sm font-medium text-foreground">Approval Workflow</p>
                  <p className="text-xs text-muted">
                    Configure how requests under this policy are approved.
                  </p>
                </div>
                <Controller
                  control={control}
                  name="isDelegated"
                  render={({ field: { value, onChange } }) => (
                    <Tabs
                      value={value ? "external" : "infisical"}
                      onValueChange={(next) => handleWorkflowChange(next === "external", onChange)}
                    >
                      <TabsList variant="filled" className="w-full" aria-label="Approval workflow">
                        <TabsTrigger value="infisical">Infisical</TabsTrigger>
                        <TabsTrigger value="external" disabled={isLegacyApprovalPolicy}>
                          External Approval System
                        </TabsTrigger>
                      </TabsList>
                    </Tabs>
                  )}
                />
                <p className="text-xs text-muted">{getWorkflowDescription()}</p>
              </div>
            )}
            {isDelegatedMode ? (
              <>
                {stepKey === "settings" && requireJustificationField}
                {stepKey === "approvers" && (
                  <DelegatedApprovalFields control={control} watch={watch} setValue={setValue} />
                )}
              </>
            ) : (
              <>
                {stepKey === "approvers" && (
                  <>
                    <div>
                      <p className="text-sm font-medium text-foreground">Approvers</p>
                      <p className="text-xs text-muted">
                        Select readable members or groups, or enter an exact project member email.
                      </p>
                    </div>
                    {isAccessPolicyType ? (
                      <>
                        {sequenceApproversFieldArray.fields.length === 1 ? (
                          <div className="flex items-start gap-3">
                            <Field className="min-w-0 flex-1">
                              <FieldLabel>Approvers</FieldLabel>
                              <FieldContent>
                                {renderApproverSelect(0)}
                                <FieldError
                                  errors={[
                                    errors.sequenceApprovers?.[0]?.user,
                                    errors.sequenceApprovers?.[0]?.group
                                  ]}
                                />
                              </FieldContent>
                            </Field>
                            <Field className="w-28">
                              <FieldLabel>Min. Approvals</FieldLabel>
                              <FieldContent>{renderMinApprovals(0, "h-9 w-full")}</FieldContent>
                            </Field>
                          </div>
                        ) : (
                          <ItemGroup className="max-h-[12rem] thin-scrollbar shrink-0 gap-0 overflow-y-auto rounded-lg border border-border bg-container">
                            {sequenceApproversFieldArray.fields.map((el, index) => (
                              <Fragment key={el.id}>
                                {index > 0 && <ItemSeparator className="m-0" />}
                                <Item
                                  onDragOver={(e) => handleDragOver(e, index)}
                                  onDrop={handleDrop}
                                  className={twMerge(
                                    "rounded-none border-0",
                                    dragOverItem === index && "bg-container-hover",
                                    draggedItem === index && "opacity-50"
                                  )}
                                >
                                  <ItemMedia>
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <IconButton
                                          type="button"
                                          draggable
                                          aria-label={`Reorder step ${index + 1}`}
                                          variant="ghost-muted"
                                          size="xs"
                                          onDragStart={(e) => handleDragStart(e, index)}
                                          onDragEnd={handleDragEnd}
                                          onKeyDown={(event) => handleReorderKeyDown(event, index)}
                                          className="cursor-move"
                                        >
                                          <GripVerticalIcon />
                                        </IconButton>
                                      </TooltipTrigger>
                                      <TooltipContent>
                                        Drag or use arrow keys to reorder
                                      </TooltipContent>
                                    </Tooltip>
                                    <Badge variant="neutral">Step {index + 1}</Badge>
                                  </ItemMedia>
                                  <ItemContent className="min-w-0">
                                    {renderApproverSelect(index)}
                                    <FieldError
                                      errors={[
                                        errors.sequenceApprovers?.[index]?.user,
                                        errors.sequenceApprovers?.[index]?.group
                                      ]}
                                    />
                                  </ItemContent>
                                  <ItemActions>
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-xs text-muted">Min</span>
                                      {renderMinApprovals(index, "h-8 w-14")}
                                    </div>
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <IconButton
                                          aria-label="Remove step"
                                          variant="ghost"
                                          size="xs"
                                          onClick={() => sequenceApproversFieldArray.remove(index)}
                                          className="text-danger hover:text-danger"
                                        >
                                          <Trash2Icon />
                                        </IconButton>
                                      </TooltipTrigger>
                                      <TooltipContent>Remove Step</TooltipContent>
                                    </Tooltip>
                                  </ItemActions>
                                </Item>
                              </Fragment>
                            ))}
                          </ItemGroup>
                        )}
                        <div>
                          <Button
                            size="xs"
                            variant="outline"
                            type="button"
                            onClick={() =>
                              sequenceApproversFieldArray.append({
                                approvals: 1,
                                user: [],
                                group: []
                              })
                            }
                          >
                            <PlusIcon />
                            Add Step
                          </Button>
                          <FieldError errors={[errors.sequenceApprovers]} />
                        </div>
                      </>
                    ) : (
                      <>
                        <Field>
                          <FieldLabel>Approvers</FieldLabel>
                          <FieldContent>
                            <Combobox
                              multiple
                              aria-label="Approvers"
                              placeholder="Select approvers or enter a member email..."
                              options={approverOptions}
                              getOptionValue={getApproverOptionValue}
                              getOptionLabel={getApproverOptionLabel}
                              getOptionKeywords={getApproverOptionKeywords}
                              renderOption={renderApproverOption}
                              isOptionDisabled={(option) =>
                                option.type === ApproverType.User &&
                                option.isOrgMembershipActive === false
                              }
                              value={selectedPolicyApprovers}
                              onValueChange={updatePolicyApprovers}
                              creation={{
                                isValid: (input, { options, selectedOptions }) =>
                                  canAddMemberEmail(input, [...selectedOptions, ...options]),
                                isDuplicate: () => false,
                                formatLabel: (input) =>
                                  formatMemberEmailCreateLabel(input, [
                                    ...selectedPolicyApprovers,
                                    ...approverOptions
                                  ]),
                                emptyLabel: MEMBER_EMAIL_HINT,
                                onCreate: (input) =>
                                  updatePolicyApprovers([
                                    ...selectedPolicyApprovers,
                                    getManualMemberOption(input, ApproverType.User)
                                  ])
                              }}
                              isError={Boolean(errors.userApprovers || errors.groupApprovers)}
                            />
                            <FieldError errors={[errors.userApprovers, errors.groupApprovers]} />
                          </FieldContent>
                        </Field>
                        <Controller
                          control={control}
                          name="approvals"
                          defaultValue={1}
                          render={({ field, fieldState: { error } }) => (
                            <Field>
                              <FieldLabel>Min. Approvals Required</FieldLabel>
                              <FieldContent>
                                <Input
                                  {...field}
                                  type="number"
                                  min={1}
                                  isError={Boolean(error)}
                                  onChange={(el) => field.onChange(parseInt(el.target.value, 10))}
                                />
                                <FieldError errors={[error]} />
                              </FieldContent>
                            </Field>
                          )}
                        />
                      </>
                    )}
                  </>
                )}
                {stepKey === "settings" && (
                  <>
                    <Controller
                      control={control}
                      name="allowedSelfApprovals"
                      defaultValue
                      render={({ field: { value, onChange } }) => (
                        <Field orientation="horizontal">
                          <FieldContent>
                            <FieldTitle>Self Approvals</FieldTitle>
                            <FieldDescription>
                              Allow approvers to review their own requests
                            </FieldDescription>
                          </FieldContent>
                          <Toggle
                            id="self-approvals"
                            aria-label="Allow self approvals"
                            variant="project"
                            checked={value}
                            onCheckedChange={onChange}
                          />
                        </Field>
                      )}
                    />
                    {!isAccessPolicyType && (
                      <Controller
                        control={control}
                        name="enforceOnSecretImports"
                        render={({ field: { value, onChange } }) => (
                          <Field orientation="horizontal">
                            <FieldContent>
                              <FieldTitle>Require Approval for Imported Secrets</FieldTitle>
                              <FieldDescription>
                                Imports from this project into this path need approval to change
                                their values.
                              </FieldDescription>
                            </FieldContent>
                            <Toggle
                              id="enforce-import-replication"
                              aria-label="Require approval for imported secrets"
                              variant="project"
                              checked={value}
                              onCheckedChange={onChange}
                            />
                          </Field>
                        )}
                      />
                    )}
                    {!isAccessPolicyType && (
                      <Controller
                        control={control}
                        name="bypassForMachineIdentities"
                        render={({ field: { value, onChange } }) => (
                          <Field orientation="horizontal">
                            <FieldContent>
                              <FieldTitle>Bypass Approval for Machine Identities</FieldTitle>
                              <FieldDescription>
                                When enabled, machine identities can modify secrets without
                                requiring approval
                              </FieldDescription>
                            </FieldContent>
                            <Toggle
                              id="bypass-machine-identities"
                              aria-label="Bypass approval for machine identities"
                              variant="project"
                              checked={value}
                              onCheckedChange={onChange}
                            />
                          </Field>
                        )}
                      />
                    )}
                    <Controller
                      control={control}
                      name="enforcementLevel"
                      defaultValue={EnforcementLevel.Hard}
                      render={({ field: { value, onChange } }) => (
                        <Field orientation="horizontal">
                          <FieldContent>
                            <FieldTitle>Bypass Approvals</FieldTitle>
                            <FieldDescription>
                              Allow certain users to bypass policy in break-glass situations
                            </FieldDescription>
                          </FieldContent>
                          <Toggle
                            id="bypass-approvals"
                            aria-label="Allow approval bypass"
                            variant="project"
                            checked={value === EnforcementLevel.Soft}
                            onCheckedChange={(v) =>
                              onChange(v ? EnforcementLevel.Soft : EnforcementLevel.Hard)
                            }
                          />
                        </Field>
                      )}
                    />
                    {enforcementLevel === EnforcementLevel.Soft && (
                      <>
                        <Field>
                          <FieldLabel>Bypassers</FieldLabel>
                          <FieldContent>
                            <Combobox
                              multiple
                              aria-label="Bypassers"
                              placeholder="Select bypassers or enter a member email..."
                              options={bypasserOptions}
                              getOptionValue={getApproverOptionValue}
                              getOptionLabel={getApproverOptionLabel}
                              getOptionKeywords={getApproverOptionKeywords}
                              renderOption={renderApproverOption}
                              isOptionDisabled={(option) =>
                                option.type === BypasserType.User &&
                                option.isOrgMembershipActive === false
                              }
                              value={selectedPolicyBypassers}
                              onValueChange={updatePolicyBypassers}
                              creation={{
                                isValid: (input, { options, selectedOptions }) =>
                                  canAddMemberEmail(input, [...selectedOptions, ...options]),
                                isDuplicate: () => false,
                                formatLabel: (input) =>
                                  formatMemberEmailCreateLabel(input, [
                                    ...selectedPolicyBypassers,
                                    ...bypasserOptions
                                  ]),
                                emptyLabel: MEMBER_EMAIL_HINT,
                                onCreate: (input) =>
                                  updatePolicyBypassers([
                                    ...selectedPolicyBypassers,
                                    getManualMemberOption(input, BypasserType.User)
                                  ])
                              }}
                              isError={Boolean(errors.userBypassers || errors.groupBypassers)}
                            />
                            <FieldError errors={[errors.userBypassers, errors.groupBypassers]} />
                          </FieldContent>
                        </Field>

                        {bypasserCount <= 0 && (
                          <Alert variant="warning">
                            <TriangleAlertIcon />
                            <AlertDescription>
                              {isAccessPolicyType && allowedSelfApprovals === false
                                ? "Self approvals are off, so nobody can bypass this policy until you select bypassers."
                                : "Not selecting specific users or groups will allow anyone to bypass this policy."}
                            </AlertDescription>
                          </Alert>
                        )}
                      </>
                    )}
                    {!isAccessPolicyType && (
                      <>
                        <Separator />
                        <Field orientation="horizontal">
                          <FieldContent>
                            <FieldTitle>Auto-Approval</FieldTitle>
                            <FieldDescription>
                              Approve requests automatically when they pass every condition of a
                              rule. Requests that don&apos;t pass go to the policy&apos;s approvers,
                              and the bypass settings still apply to them.
                            </FieldDescription>
                          </FieldContent>
                          <Toggle
                            id="auto-approval"
                            aria-label="Auto-approval"
                            variant="project"
                            checked={isAutoApprovalOn}
                            onCheckedChange={setIsAutoApprovalOn}
                          />
                        </Field>
                        {isAutoApprovalOn && (
                          <>
                            <AutoApprovalBuilder
                              source={autoApprovalSource}
                              draft={autoApprovalDraft}
                              onChange={setAutoApprovalDraft}
                              showErrors={showAutoApprovalErrors}
                              requesterOptions={requesterOptions}
                              fieldsDescription="Fields on the change request form, such as a Jira ticket. Rules check what requesters enter."
                              emptyRulesText="No rules added. Every request waits for the policy's approvers."
                            />
                            <Alert>
                              <InfoIcon />
                              <AlertDescription>
                                Auto-approval approves the change request but never merges it. The
                                requester merges it themselves when ready.
                              </AlertDescription>
                            </Alert>
                          </>
                        )}
                      </>
                    )}
                    {isAccessPolicyType && requireJustificationField}
                  </>
                )}
              </>
            )}
            {stepKey === "alerts" &&
              (isAlertsUnavailable ? (
                <p className="text-sm text-danger">
                  Couldn&apos;t load this policy&apos;s alerts. Saving leaves them unchanged. Close
                  and reopen the policy to try again.
                </p>
              ) : (
                <PolicyAlertsFields
                  projectId={projectId}
                  policyType={formPolicyType}
                  policyId={editValues?.id}
                />
              ))}
            {stepKey === "review" && (
              <div className="flex flex-col gap-y-8">
                <ReviewGroup title="Scope">
                  <ReviewDetail label="Policy Type">
                    {policyDetails[formPolicyType].name}
                  </ReviewDetail>
                  <ReviewDetail label="Policy Name">{watch("name") || "Not set"}</ReviewDetail>
                  <ReviewDetail label="Environments">
                    {formEnvironments.map((env) => env.name).join(", ")}
                  </ReviewDetail>
                  <ReviewDetail label="Secret Path">{formSecretPath}</ReviewDetail>
                </ReviewGroup>
                <ReviewGroup title="Approvers">
                  {isDelegatedMode && (
                    <ReviewDetail label="Approval Workflow">External Approval System</ReviewDetail>
                  )}
                  {!isAccessPolicyType && (
                    <>
                      <ReviewDetail label="Approvers">
                        {selectedPolicyApprovers.map(getApproverOptionLabel).join(", ")}
                      </ReviewDetail>
                      <ReviewDetail label="Min. Approvals">{watch("approvals")}</ReviewDetail>
                    </>
                  )}
                  {isAccessPolicyType &&
                    !isDelegatedMode &&
                    sequenceApproversFieldArray.fields.map((field, index) => (
                      <ReviewDetail key={field.id} label={`Step ${index + 1}`}>
                        {getStepApprovers(index).map(getApproverOptionLabel).join(", ")} (min.{" "}
                        {watch(`sequenceApprovers.${index}.approvals`)})
                      </ReviewDetail>
                    ))}
                </ReviewGroup>
                <ReviewGroup title="Settings">
                  {isAccessPolicyType && (
                    <>
                      <ReviewDetail label="Max. Time Period">
                        {watch("maxTimePeriod") || "Permanent"}
                      </ReviewDetail>
                      <ReviewDetail label="Request Expiration">
                        {watch("requestExpirationTime") || "Never"}
                      </ReviewDetail>
                      <ReviewDetail label="Require Justification">
                        {onOff(watch("requireJustification"))}
                      </ReviewDetail>
                    </>
                  )}
                  {!isDelegatedMode && (
                    <>
                      <ReviewDetail label="Self Approvals">
                        {onOff(allowedSelfApprovals)}
                      </ReviewDetail>
                      {!isAccessPolicyType && (
                        <>
                          <ReviewDetail label="Require Approval for Imported Secrets">
                            {onOff(watch("enforceOnSecretImports"))}
                          </ReviewDetail>
                          <ReviewDetail label="Bypass Approval for Machine Identities">
                            {onOff(watch("bypassForMachineIdentities"))}
                          </ReviewDetail>
                        </>
                      )}
                      <ReviewDetail label="Bypass Approvals">
                        {onOff(enforcementLevel === EnforcementLevel.Soft)}
                      </ReviewDetail>
                      {enforcementLevel === EnforcementLevel.Soft && (
                        <ReviewDetail label="Bypassers">
                          {selectedPolicyBypassers.map(getApproverOptionLabel).join(", ") ||
                            "Not selected"}
                        </ReviewDetail>
                      )}
                      {!isAccessPolicyType && (
                        <ReviewDetail label="Auto-Approval">{onOff(isAutoApprovalOn)}</ReviewDetail>
                      )}
                    </>
                  )}
                </ReviewGroup>
                <ReviewGroup title="Alerts">
                  {reviewAlerts.length ? (
                    reviewAlerts.map(({ eventType, channels }) => (
                      <ReviewDetail key={eventType} label={ALERT_EVENT_TYPE_LABELS[eventType]}>
                        {channels
                          .map((channel) => `${channel.name}: ${describeChannel(channel)}`)
                          .join(", ")}
                      </ReviewDetail>
                    ))
                  ) : (
                    <p className="text-sm text-muted">
                      None. You can add alerts later from Edit Policy.
                    </p>
                  )}
                </ReviewGroup>
              </div>
            )}
          </div>
        </div>
        <AlertDialog
          open={Boolean(directImports)}
          onOpenChange={(open) => {
            if (open) return;
            setDirectImports(null);
            onToggle(false);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogMedia>
                <TriangleAlertIcon className="text-warning" />
              </AlertDialogMedia>
              <AlertDialogTitle>Recreate Imports That Ignore This Policy</AlertDialogTitle>
              <AlertDialogDescription>
                The policy was saved.{" "}
                {directImports?.length === 1
                  ? "This import reads its source directly"
                  : `These ${directImports?.length} imports read their source directly`}
                , so changes to their values won&apos;t need approval. Recreate each one as an
                import that respects approval policies, and delete the old one after the new
                import&apos;s first change request is merged.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <ul className="flex max-h-60 flex-col overflow-y-auto rounded-md border border-border text-sm">
              {directImports?.map((secretImport) => (
                <li
                  key={secretImport.id}
                  className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-2 last:border-b-0"
                >
                  <Badge variant="neutral">{secretImport.environment.name}</Badge>
                  <span className="font-mono text-xs">{secretImport.secretPath}</span>
                  <span className="text-muted">imports</span>
                  <Badge variant="neutral">{secretImport.sourceEnvironment.name}</Badge>
                  <span className="font-mono text-xs">{secretImport.sourceSecretPath}</span>
                </li>
              ))}
            </ul>
            <AlertDialogFooter>
              <AlertDialogAction variant="project">Done</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <SheetFooter className="items-center justify-end border-t">
          {!isEditMode && (
            <span className="mr-auto text-xs text-muted">
              Step {stepIndex + 1} of {steps.length}
            </span>
          )}
          <Button
            onClick={canGoBack ? () => setStepIndex(stepIndex - 1) : onRequestClose}
            variant="outline"
            type="button"
            isDisabled={isSubmitting}
          >
            {canGoBack ? "Back" : "Close"}
          </Button>
          <Button
            type="submit"
            variant="project"
            isPending={isSubmitting}
            isDisabled={isSubmitting}
          >
            {canSubmit ? submitLabel : "Continue"}
          </Button>
        </SheetFooter>
      </form>
    </FormProvider>
  );
};

// The saved alerts go into the form's starting values, so the form waits for them rather than resetting later
// and coming up dirty.
const EditPolicyForm = ({
  editValues,
  ...props
}: ComponentProps<typeof Form> & { editValues: TAccessApprovalPolicy }) => {
  const {
    data: savedAlerts,
    isFetchedAfterMount,
    isError
  } = useListAlerts(
    {
      resourceType: POLICY_ALERT_RESOURCE_TYPES[editValues.policyType],
      resourceId: editValues.id,
      projectId: props.projectId
    },
    { refetchOnMount: "always" }
  );

  if (!isFetchedAfterMount) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner size="lg" label="Loading policy" />
      </div>
    );
  }

  return (
    <Form
      {...props}
      editValues={editValues}
      savedAlerts={savedAlerts}
      isAlertsUnavailable={isError}
    />
  );
};

export const AccessPolicyForm = ({ isOpen, onToggle, editValues, ...props }: Props) => {
  const isEditMode = Boolean(editValues);
  const [isDirty, setIsDirty] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const closeSheet = useCallback(() => {
    setIsDirty(false);
    setIsSubmitting(false);
    onToggle(false);
  }, [onToggle]);

  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty, onDiscard: closeSheet });

  const handleSheetOpenChange = (open: boolean) => {
    if (!open) {
      if (!isSubmitting) requestDiscard();
      return;
    }

    onToggle(true);
  };

  const formProps = {
    ...props,
    onToggle: closeSheet,
    isEditMode,
    onDirtyChange: setIsDirty,
    onSubmittingChange: setIsSubmitting,
    onRequestClose: requestDiscard
  };

  return (
    <>
      <Sheet open={isOpen} onOpenChange={handleSheetOpenChange}>
        <SheetContent className="flex h-full flex-col gap-y-0 overflow-y-auto sm:max-w-4xl">
          <SheetHeader className="border-b">
            <SheetTitle>{isEditMode ? "Edit Policy" : "Add Policy"}</SheetTitle>
          </SheetHeader>
          {editValues ? (
            <EditPolicyForm {...formProps} editValues={editValues} />
          ) : (
            <Form {...formProps} />
          )}
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Changes?"
        description="Your unsaved policy changes will be lost."
      />
    </>
  );
};
