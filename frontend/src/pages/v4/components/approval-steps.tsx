import { Count } from "@infisical/cipher/ui/badge";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline } from "@infisical/cipher/ui/layout";
import { List, ListRow, ListSection } from "@infisical/cipher/ui/list";
import { Meta } from "@infisical/cipher/ui/text";

export type ApprovalStep = {
  id: string;
  name?: string | null;
  requiredApprovals: number;
  approvers: { id: string; name: string; kind: "user" | "group" }[];
};

export const ApprovalSteps = ({ steps }: { steps: ApprovalStep[] }) => (
  <List label="Approval steps" variant="flush" size="sm">
    <ListSection label="Approval steps">
      {steps.map((step, index) => {
        const number = index + 1;
        const name = step.name || `Step ${number}`;
        return (
          <ListRow
            key={step.id}
            value={String(number)}
            label={name}
            title={name}
            selectable={false}
            media={<Count tone="neutral">{number}</Count>}
            description={
              step.approvers.length ? (
                <Inline gap={8}>
                  {step.approvers.map((approver) => (
                    <Inline key={approver.id} gap={4} align="first-line" wrap={false}>
                      <Icon name={approver.kind === "group" ? "users" : "user"} />
                      <span>{approver.name}</span>
                    </Inline>
                  ))}
                </Inline>
              ) : (
                <Meta mono={false}>No approvers</Meta>
              )
            }
            meta={<Meta mono={false}>{`${step.requiredApprovals} required`}</Meta>}
          />
        );
      })}
    </ListSection>
  </List>
);
