import { useEffect, useRef, useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";

import type {
  TAutoApprovalInputDetails,
  TAutoApprovalInputValue
} from "@app/hooks/api/approvalPolicies";

import { failed, toast } from "../../../access/toast";
import { useV4Adapter } from "../../../data/adapters";
import type { ChangeRequest } from "./parts";

const inputKey = (input: { connectionId: string; subject: string }) =>
  `${input.connectionId}:${input.subject}`;

const toInputValues = (
  inputs: TAutoApprovalInputDetails[],
  values: Record<string, string>
): TAutoApprovalInputValue[] =>
  inputs
    .map((input) => ({
      connectionId: input.connectionId,
      subject: input.subject,
      value: values[inputKey(input)]?.trim() ?? ""
    }))
    .filter(({ value }) => value);

const describe = (request: ChangeRequest) => {
  const inputs = request.autoApprovalInputs;
  const together = request.policy.autoApprovalInputsRequiredTogether;
  const labels = new Intl.ListFormat("en", {
    type: together ? "conjunction" : "disjunction"
  }).format([...new Set(inputs.map(({ label }) => `a ${label}`))]);
  if (request.policy.isAutoApprovalInputRequired)
    return `This request can be approved automatically. Provide ${labels} to skip the review.`;
  if (inputs.length)
    return `This request can be approved automatically. Provide ${labels} if you have ${together ? "them" : "one"}, then check the policy's rules.`;
  return "This request can be approved automatically. Check the policy's rules to skip the review.";
};

export const AutoApproveCard = ({
  request,
  projectId,
  focus
}: {
  request: ChangeRequest;
  projectId: string;
  focus: boolean;
}) => {
  const submit = useV4Adapter("secrets").useSubmitAutoApproval();
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const inputs = request.autoApprovalInputs;
  const together = request.policy.autoApprovalInputsRequiredTogether;
  const hasValue = (input: TAutoApprovalInputDetails) => Boolean(values[inputKey(input)]?.trim());
  let missing: string | undefined;
  if (request.policy.isAutoApprovalInputRequired) {
    const complete = together ? inputs.every(hasValue) : inputs.some(hasValue);
    if (!complete) missing = together ? "Fill in every field first" : "Fill in a field first";
  }

  useEffect(() => {
    if (!focus) return undefined;
    const frame = requestAnimationFrame(() => {
      const card = cardRef.current;
      if (!card) return;
      card.scrollIntoView({ block: "nearest" });
      card.querySelector<HTMLElement>("input, button:not(:disabled)")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [focus]);

  const run = async () => {
    setSubmitting(true);
    try {
      const { autoApprovedAt } = await submit.mutateAsync({
        id: request.id,
        projectId,
        autoApprovalInputs: toInputValues(inputs, values)
      });
      setValues({});
      if (autoApprovedAt) toast({ tone: "ok", title: "Change request auto-approved" });
      else
        toast({
          title: "No auto-approval rule approved this change request",
          description: "It needs a review from its approvers."
        });
    } catch (error) {
      failed("Couldn't check the auto-approval rules", error);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card ref={cardRef} title="Auto-approve" description={describe(request)}>
      <Stack gap={16}>
        {inputs.map((input) => {
          const key = inputKey(input);
          const ambiguous = inputs.filter(({ label }) => label === input.label).length > 1;
          return (
            <Field
              key={key}
              label={ambiguous ? `${input.label} from ${input.connectionName}` : input.label}
              optional={!request.policy.isAutoApprovalInputRequired || !together}
              wide
            >
              <Input
                maxLength={2048}
                placeholder={input.placeholder}
                value={values[key] ?? ""}
                onChange={(event) =>
                  setValues((current) => ({ ...current, [key]: event.target.value }))
                }
              />
            </Field>
          );
        })}
        <Button loading={submitting} disabledReason={missing} onClick={run}>
          Auto-approve
        </Button>
      </Stack>
    </Card>
  );
};
