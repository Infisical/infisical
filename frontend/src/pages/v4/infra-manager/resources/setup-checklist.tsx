import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Icon } from "@infisical/cipher/ui/icon";
import { List, ListRow } from "@infisical/cipher/ui/list";
import { Link } from "@tanstack/react-router";

import { InfraSetupStep, type TInfraSetupStep } from "@app/hooks/api/infraManager";

import { useGo } from "../../links";
import { infraHref } from "./shared";

const STEP_ICON = {
  [InfraSetupStep.Repository]: "git",
  [InfraSetupStep.Executor]: "server",
  [InfraSetupStep.FirstRun]: "list-checks"
} as const;

// The repository and gateway are set once on the project, for every stack.

const SETTINGS_STEP = {
  [InfraSetupStep.Repository]: { tab: "tab-version-control", label: "Connect repository" },
  [InfraSetupStep.Executor]: { tab: "tab-execution", label: "Choose gateway" }
} as const;

export const SetupChecklist = ({
  orgId,
  projectId,
  steps,
  startRunBlocker,
  onStartRun
}: {
  orgId: string;
  projectId: string;
  steps: TInfraSetupStep[];
  startRunBlocker: string | null;
  onStartRun: () => void;
}) => {
  const go = useGo();
  const nextStep = steps.find((step) => !step.isComplete)?.step;
  const done = steps.filter((step) => step.isComplete).length;

  const action = (step: InfraSetupStep) => {
    const variant = step === nextStep ? "accent" : "outline";
    if (step === InfraSetupStep.FirstRun)
      return (
        <Button
          variant={variant}
          size="sm"
          icon="plus"
          disabledReason={startRunBlocker ?? undefined}
          onClick={onStartRun}
        >
          Start run
        </Button>
      );
    const { tab, label } = SETTINGS_STEP[step];
    return (
      <Button variant={variant} size="sm" asChild>
        <Link {...go.link(infraHref(orgId, projectId, `/settings?selectedTab=${tab}`))}>
          {label}
        </Link>
      </Button>
    );
  };

  return (
    <Card
      title="Get started"
      description={`${done} of ${steps.length} steps done. Finish them to plan and apply this project's infrastructure.`}
    >
      <List label="Setup steps" variant="flush">
        {steps.map(({ step, title, description, isComplete }) => (
          <ListRow
            key={step}
            value={step}
            label={`${isComplete ? "Done" : "To do"}: ${title}`}
            title={title}
            description={description}
            media={<Icon name={isComplete ? "check-c" : STEP_ICON[step]} />}
            resolved={isComplete}
            actions={isComplete ? undefined : action(step)}
          />
        ))}
      </List>
    </Card>
  );
};
