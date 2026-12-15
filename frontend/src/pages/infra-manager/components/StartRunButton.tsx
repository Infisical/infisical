import { useState } from "react";
import { PlayIcon } from "lucide-react";

import { Button, Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";
import { useProject } from "@app/context";
import { getInfraStartRunSetupBlocker, useInfraProject } from "@app/hooks/api/infraManager";

import { StartRunDialog } from "./StartRunDialog";

const blockedReason = (settings: ReturnType<typeof useInfraProject>["settings"]) => {
  const setupBlocker = getInfraStartRunSetupBlocker(settings);
  if (setupBlocker) return setupBlocker;
  if (settings.lock) return `State is locked by ${settings.lock.lockedBy}.`;
  return null;
};

export const StartRunButton = ({ variant = "project" }: { variant?: "project" | "outline" }) => {
  const { projectId } = useProject();
  const { settings, isPending } = useInfraProject(projectId);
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
