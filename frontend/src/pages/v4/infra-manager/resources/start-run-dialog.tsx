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

import { saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { useGo } from "../../links";
import { infraHref } from "./shared";

export const StartRunDialog = ({
  orgId,
  projectId,
  onOpenChange
}: {
  orgId: string;
  projectId: string;
  onOpenChange: (open: boolean) => void;
}) => {
  const { actions } = useV4Adapter("infraManager");
  const { user } = useV4Session();
  const go = useGo();
  const [kind, setKind] = useState(InfraRunKind.PlanAndApply);
  const [message, setMessage] = useState("");

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Start run</DialogTitle>
        </DialogHeader>
        <form
          id="infra-start-run"
          onSubmit={(event) => {
            event.preventDefault();
            const run = actions.startRun({
              projectId,
              kind,
              message: message.trim() || `${INFRA_RUN_KIND_LABELS[kind]} from the dashboard`,
              createdBy: user.name || user.email
            });
            saved("Run started");
            onOpenChange(false);
            go(infraHref(orgId, projectId, `/runs/${run.id}`));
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
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="accent" type="submit" form="infra-start-run">
            Start run
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
