import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger
} from "@infisical/cipher/ui/accordion";
import { Button } from "@infisical/cipher/ui/button";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Meta, SmallText, StatusText } from "@infisical/cipher/ui/text";

import type { TAutoApprovalAiOutcome, TAutoApprovalOutcome } from "@app/hooks/api/approvalPolicies";

type Rule = TAutoApprovalOutcome["rules"][number];
type Condition = Rule["conditions"][number];

const MAX_TOOL_INPUT_LENGTH = 120;

const toolInput = (input: unknown) => {
  const text = JSON.stringify(input ?? {});
  return text.length > MAX_TOOL_INPUT_LENGTH ? `${text.slice(0, MAX_TOOL_INPUT_LENGTH)}...` : text;
};

export const LinkedRecord = ({ input }: { input: TAutoApprovalOutcome["inputs"][number] }) =>
  input.url ? (
    <Button variant="link" asChild>
      <a href={input.url} target="_blank" rel="noopener noreferrer">
        {input.value}
      </a>
    </Button>
  ) : (
    input.value
  );

const ruleSummary = (rule: Rule) => {
  const failures = rule.conditions.filter((condition) => !condition.passed).length;
  const total = rule.conditions.length;
  if (!failures) return `All ${total} ${total === 1 ? "check" : "checks"} passed`;
  return `${failures} of ${total} ${total === 1 ? "check" : "checks"} failed`;
};

const AiDecision = ({ ai }: { ai: TAutoApprovalAiOutcome }) => (
  <Stack gap={4}>
    <SmallText>{ai.reason}</SmallText>
    {ai.toolCalls.map((call, position) => (
      <Inline key={`${call.tool}:${String(position)}`} gap={8}>
        <Meta>{call.tool}</Meta>
        <Meta>{toolInput(call.input)}</Meta>
        {call.connectionName && <SmallText muted>via {call.connectionName}</SmallText>}
        <SmallText muted>{call.error ?? call.summary}</SmallText>
      </Inline>
    ))}
    {ai.model && !ai.error && <SmallText muted>Decided by {ai.model}</SmallText>}
  </Stack>
);

const ConditionResult = ({ condition }: { condition: Condition }) => (
  <Stack gap={2}>
    <StatusText tone={condition.passed ? "ok" : "bad"} icon={condition.passed ? "check" : "x"}>
      {condition.description}
    </StatusText>
    {!condition.passed && condition.reason && !condition.ai && (
      <SmallText muted>{condition.reason}</SmallText>
    )}
    {condition.ai && <AiDecision ai={condition.ai} />}
  </Stack>
);

export const AutoApprovalOutcome = ({
  outcome,
  showInputs = false
}: {
  outcome: TAutoApprovalOutcome;
  showInputs?: boolean;
}) => {
  const approvingRule = outcome.rules.find((rule) => rule.id === outcome.approvedByRuleId);
  const approved = Boolean(outcome.approvedAt && (approvingRule || !outcome.rules.length));
  const rules = approved && approvingRule ? [approvingRule] : outcome.rules;
  return (
    <Stack gap={8}>
      <StatusText tone={approved ? "ok" : "neutral"} icon={approved ? "check-c" : "minus"}>
        {approved ? "Approved by a rule" : "No rule passed"}
      </StatusText>
      {showInputs && outcome.inputs.length > 0 && (
        <Inline gap={16}>
          {outcome.inputs.map((input) => (
            <SmallText key={`${input.label}:${input.value}`} muted>
              {input.label}: <LinkedRecord input={input} />
            </SmallText>
          ))}
        </Inline>
      )}
      {rules.length > 0 && (
        <Accordion type="multiple">
          {rules.map((rule) => {
            const passed = rule.conditions.every((condition) => condition.passed);
            return (
              <AccordionItem key={rule.id} value={rule.id}>
                <AccordionTrigger>
                  <Stack gap={2}>
                    <StatusText tone={passed ? "ok" : "bad"} icon={passed ? "check" : "x"}>
                      {rule.name}
                    </StatusText>
                    <SmallText muted>{ruleSummary(rule)}</SmallText>
                  </Stack>
                </AccordionTrigger>
                <AccordionContent>
                  <Stack gap={8}>
                    {rule.conditions.map((condition) => (
                      <ConditionResult key={condition.id} condition={condition} />
                    ))}
                  </Stack>
                </AccordionContent>
              </AccordionItem>
            );
          })}
        </Accordion>
      )}
    </Stack>
  );
};
