import { useState } from "react";
import { PlayIcon } from "lucide-react";

import { Button, Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";
import { getInfraStartRunSetupBlocker, useInfraProject } from "@app/hooks/api/infraManager";

import { StartRunDialog } from "./StartRunDialog";
import { useInfraStackRef } from "./useInfraScope";

const blockedReason = (settings: ReturnType<typeof useInfraProject>["settings"]) => {
  const setupBlocker = getInfraStartRunSetupBlocker(settings);
  if (setupBlocker) return setupBlocker;
  if (settings.lock) return `State is locked by ${settings.lock.lockedBy}.`;
  return null;
};

export const StartRunButton = ({ variant = "project" }: { variant?: "project" | "outline" }) => {
  const stack = useInfraStackRef();
  const { projectId, stackId } = stack;
  const { settings, isPending } = useInfraProject(projectId, stackId);
  const [isOpen, setIsOpen] = useState(false);
  const reason = isPending ? null : blockedReason(settings);

  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <span>
            <Button
              variant={variant}
              isDisabled={isPending || Boolean(reason)}
              onClick={() => setIsOpen(true)}
            >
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
