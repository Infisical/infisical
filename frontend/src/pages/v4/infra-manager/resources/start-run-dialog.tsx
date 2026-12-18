import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { RadioGroup, RadioGroupCard } from "@infisical/cipher/ui/radio-group";

import {
  INFRA_RUN_KIND_DESCRIPTIONS,
  INFRA_RUN_KIND_LABELS,
  InfraRunKind
} from "@app/hooks/api/infraManager";

import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { useGo } from "../../links";
import { attempt, stackHref } from "./shared";

export const StartRunDialog = ({
  orgId,
  projectId,
  stackId,
  onOpenChange
}: {
  orgId: string;
  projectId: string;
  stackId: string;
  onOpenChange: (open: boolean) => void;
}) => {
  const { actions } = useV4Adapter("infraManager");
  const { user } = useV4Session();
  const go = useGo();
  const [kind, setKind] = useState(InfraRunKind.PlanAndApply);
  const [message, setMessage] = useState("");
  const [starting, setStarting] = useState(false);

  return (
    <Dialog open onOpenChange={(open) => !starting && onOpenChange(open)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Start run</DialogTitle>
        </DialogHeader>
        <form
          id="infra-start-run"
          onSubmit={async (event) => {
            event.preventDefault();
            if (starting) return;
            setStarting(true);
            let runId = "";
            const isStarted = await attempt(
              actions
                .startRun({
                  projectId,
                  stackId,
                  kind,
                  message: message.trim() || `${INFRA_RUN_KIND_LABELS[kind]} from the dashboard`,
                  createdBy: user.name || user.email
                })
                .then((run) => {
                  runId = run.id;
                }),
              "Run started",
              "Couldn't start the run"
            );
            setStarting(false);
            if (!isStarted) return;
            onOpenChange(false);
            go(stackHref(orgId, projectId, stackId, `/runs/${runId}`));
          }}
        >
          <Stack gap={16}>
            <Field label="Run type">
              <RadioGroup value={kind} onValueChange={(value) => setKind(value as InfraRunKind)}>
                {Object.values(InfraRunKind).map((value) => (
                  <RadioGroupCard
                    key={value}
                    value={value}
                    title={INFRA_RUN_KIND_LABELS[value]}
                    description={INFRA_RUN_KIND_DESCRIPTIONS[value]}
                  />
                ))}
              </RadioGroup>
            </Field>
            <Field label="Message" optional description="Shown in the run list.">
              <Input
                value={message}
                maxLength={255}
                placeholder="Why this run is needed"
                onChange={(event) => setMessage(event.target.value)}
              />
            </Field>
          </Stack>
        </form>
        <DialogFooter>
          <Button
            variant="ghost"
            disabledReason={starting ? "The run is being started." : undefined}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button variant="accent" type="submit" form="infra-start-run" loading={starting}>
            Start run
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
