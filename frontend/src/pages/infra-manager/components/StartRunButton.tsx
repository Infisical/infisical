import { useState } from "react";
import { PlayIcon } from "lucide-react";

import { Button, Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";
import { useProject } from "@app/context";
import { useInfraWorkspace } from "@app/hooks/api/infraManager";

import { StartRunDialog } from "./StartRunDialog";

const blockedReason = (settings: ReturnType<typeof useInfraWorkspace>["settings"]) => {
  if (!settings.executor) return "Choose a gateway to run on in Settings first.";
  if (settings.lock) return `State is locked by ${settings.lock.lockedBy}.`;
  return null;
};

export const StartRunButton = ({ variant = "project" }: { variant?: "project" | "outline" }) => {
  const { projectId } = useProject();
  const { settings } = useInfraWorkspace(projectId);
  const [isOpen, setIsOpen] = useState(false);
  const reason = blockedReason(settings);

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <span>
            <Button variant={variant} isDisabled={Boolean(reason)} onClick={() => setIsOpen(true)}>
              <PlayIcon />
              Start Run
            </Button>
          </span>
        </TooltipTrigger>
        {reason && <TooltipContent>{reason}</TooltipContent>}
      </Tooltip>
      <StartRunDialog isOpen={isOpen} onOpenChange={setIsOpen} />
    </>
  );
};
