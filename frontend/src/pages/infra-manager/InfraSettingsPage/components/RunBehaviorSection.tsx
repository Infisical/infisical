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
import { useProject } from "@app/context";
import { infraManagerActions, useInfraWorkspace } from "@app/hooks/api/infraManager";

import { runInfraAction } from "../../components/runInfraAction";
import { ToggleRow } from "./SettingRow";

export const RunBehaviorSection = () => {
  const { projectId } = useProject();
  const { settings } = useInfraWorkspace(projectId);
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
          description="Apply a successful plan without waiting for someone to confirm it. Pull request plans are never applied, and destroy runs always wait."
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
              infraManagerActions.updateSettings(projectId, { autoApply }),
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
