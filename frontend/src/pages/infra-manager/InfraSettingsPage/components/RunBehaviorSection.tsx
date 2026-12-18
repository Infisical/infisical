import { useState } from "react";

import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle
} from "@app/components/v3";
import { infraManagerActions, useInfraProject } from "@app/hooks/api/infraManager";

import { runInfraAction } from "../../components/runInfraAction";
import { useInfraScope } from "../../components/useInfraScope";
import { ToggleRow } from "./SettingRow";

export const RunBehaviorSection = () => {
  const scope = useInfraScope();
  const { settings } = useInfraProject(scope.projectId, scope.stackId);
  const [autoApply, setAutoApply] = useState(settings.autoApply);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Run Behavior</CardTitle>
        <CardDescription>
          What happens when a run&apos;s plan finishes, however the run was started.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ToggleRow
          id="infra-auto-apply"
          label="Auto-Apply"
          description="Apply a successful plan without waiting for someone to confirm it, including the run a merged pull request starts. A plan on an open pull request is never applied, and destroy runs always wait."
          isChecked={autoApply}
          onChange={setAutoApply}
        />
      </CardContent>
      <CardFooter className="justify-end">
        <Button
          variant="project"
          isDisabled={autoApply === settings.autoApply}
          onClick={() =>
            runInfraAction(
              infraManagerActions.updateSettings(scope, { autoApply }),
              "Run behavior saved",
              "Couldn't save run behavior"
            )
          }
        >
          Save
        </Button>
      </CardFooter>
    </Card>
  );
};
