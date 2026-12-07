import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger
} from "@infisical/cipher/ui/accordion";
import { Stack } from "@infisical/cipher/ui/layout";
import { SmallText, StatusText } from "@infisical/cipher/ui/text";

import type { TAutoApprovalOutcome } from "@app/hooks/api/approvalPolicies";

type Rule = TAutoApprovalOutcome["rules"][number];

const ruleSummary = (rule: Rule) => {
  const failures = rule.conditions.filter((condition) => !condition.passed).length;
  const total = rule.conditions.length;
  if (!failures) return `All ${total} ${total === 1 ? "check" : "checks"} passed`;
  return `${failures} of ${total} ${total === 1 ? "check" : "checks"} failed`;
};

export const AutoApprovalOutcome = ({ outcome }: { outcome: TAutoApprovalOutcome }) => {
  const approvingRule = outcome.rules.find((rule) => rule.id === outcome.approvedByRuleId);
  const approved = Boolean(outcome.approvedAt && approvingRule);
  const rules = approved && approvingRule ? [approvingRule] : outcome.rules;
  return (
    <Stack gap={8}>
      <StatusText tone={approved ? "ok" : "neutral"} icon={approved ? "check-c" : "minus"}>
        {approved ? "Approved by a rule" : "No rule passed"}
      </StatusText>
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
                    <Stack key={condition.id} gap={2}>
                      <StatusText
                        tone={condition.passed ? "ok" : "bad"}
                        icon={condition.passed ? "check" : "x"}
                      >
                        {condition.description}
                      </StatusText>
                      {!condition.passed && condition.reason && (
                        <SmallText muted>{condition.reason}</SmallText>
                      )}
                    </Stack>
                  ))}
                </Stack>
              </AccordionContent>
            </AccordionItem>
          );
        })}
      </Accordion>
    </Stack>
  );
};
