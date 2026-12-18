import { useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { MultiStep } from "@infisical/cipher/ui/multi-step";

import { useOrgId } from "../../../../access/permissions";
import { errorMessage } from "../../../../access/toast";
import { toMemberEmails } from "../../../../cert-manager/SettingsPage/alert-model";
import { useV4Adapter } from "../../../../data/adapters";
import { ReminderFields, useReminderDraft } from "../row-actions/annotations";
import type { TargetOutcome } from "../row-actions/types";
import { KeyEnvironmentTargets } from "./environment-targets";
import { KeyLookupError, LOOKUP_BLOCK } from "./lookup-error";
import { reportOutcomes } from "./outcomes";
import { eligibleTargets, type KeyTarget } from "./targets";
import type { KeyEntries } from "./use-key-entries";

import styles from "./key-scope.module.css";

const eligibleSecretId = (targets: readonly KeyTarget[]) =>
  targets.find((target) => target.secret && !target.block)?.secret?.id ?? "";

export function KeyReminderDialog({
  name,
  projectId,
  path,
  targets,
  lookup,
  labelOf,
  onRefresh,
  onClose
}: {
  name: string;
  projectId: string;
  path: string;
  targets: KeyTarget[];
  lookup?: KeyEntries;
  labelOf: (environment: string) => string;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const adapter = useV4Adapter("secrets");
  const addReminder = adapter.useAddReminderIfAbsent();
  const orgUsers = adapter.useReminderMembers(useOrgId());
  const draft = useReminderDraft(projectId);
  const [choice, setChosen] = useState<string[]>();
  const eligible = eligibleTargets(targets);
  const chosen = choice ?? eligible;
  const chosenSet = new Set(chosen);
  const selected = targets.flatMap((target) =>
    target.secret && !target.block && chosenSet.has(target.environment.value) ? [target.secret] : []
  );
  const completed = useRef(false);
  const unresolved = lookup && (lookup.failed || !lookup.entries);
  const noneEligible = !unresolved && !eligible.length;

  let saveBlock: string | undefined;
  if (unresolved) saveBlock = LOOKUP_BLOCK;
  else if (noneEligible) saveBlock = "Every environment already has a reminder or can't take one";
  else if (!selected.length) saveBlock = "Select at least one environment";

  const save = async () => {
    const { schedule, channels } = draft.toInput();
    const outcomes = await Promise.all(
      selected.map(async (secret): Promise<TargetOutcome & { added?: boolean }> => {
        try {
          const result = await addReminder({
            secretId: secret.id,
            message: schedule.message,
            repeatDays: schedule.repeatDays ?? null,
            fromDate: schedule.fromDate ? new Date(schedule.fromDate) : null,
            nextReminderDate: schedule.nextReminderDate
              ? new Date(schedule.nextReminderDate)
              : null,
            recipients: [],
            channels
          });
          if (result === "exists")
            return {
              environment: secret.environment,
              status: "failed",
              error: `${labelOf(secret.environment)} got a reminder from someone else, so it was left as is`,
              added: true
            };
          return { environment: secret.environment, status: "written" };
        } catch (error) {
          return {
            environment: secret.environment,
            status: "failed",
            error: errorMessage(error) || "Please try again."
          };
        }
      })
    );
    reportOutcomes(outcomes, labelOf, {
      done: `Added a reminder to ${name}`,
      failed: `Couldn't add a reminder to ${name}`
    });
    if (outcomes.some((outcome) => outcome.status !== "failed" || outcome.added)) onRefresh();
    const retryable = outcomes.filter((outcome) => outcome.status === "failed" && !outcome.added);
    if (outcomes.some((outcome) => outcome.status === "failed")) {
      setChosen(retryable.map((outcome) => outcome.environment));
      return false;
    }
    completed.current = true;
    onClose();
    return true;
  };

  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: draft.dirty,
    onDiscard: onClose
  });
  const count = selected.length;
  return (
    <>
      <MultiStep
        variant="dialog"
        completeVariant="accent"
        open
        onOpenChange={(open) => {
          if (open) return;
          if (completed.current) onClose();
          else requestDiscard();
        }}
        title={`Add reminder to ${name}`}
        description="Reminders apply as soon as you save, even where a change policy covers the folder."
        completeLabel={count > 1 ? `Add in ${count} environments` : "Add reminder"}
        onComplete={save}
        steps={[
          {
            title: "Reminder",
            disabledReason: saveBlock,
            validate: draft.validate,
            content: (
              <div className={styles.body}>
                {unresolved ? (
                  <KeyLookupError
                    name={name}
                    lookup={{ ...lookup, retrying: lookup.retrying || !lookup.failed }}
                  />
                ) : (
                  <KeyEnvironmentTargets
                    name={name}
                    projectId={projectId}
                    path={path}
                    targets={targets}
                    value={chosen}
                    onChange={setChosen}
                    showReview={false}
                  />
                )}
                {noneEligible ? (
                  <Alert tone="info">
                    Reminders that already exist are edited in each environment.
                  </Alert>
                ) : (
                  <ReminderFields
                    secretId={selected[0]?.id ?? eligibleSecretId(targets)}
                    projectId={projectId}
                    canEdit
                    members={toMemberEmails(orgUsers.data)}
                    form={draft.form}
                    errors={draft.errors}
                    channelErrors={draft.channelErrors}
                    hasNoRecipients={false}
                    onPatch={draft.patch}
                    onChannelErrorsChange={draft.setChannelErrors}
                  />
                )}
              </div>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
}
