import { Button } from "@infisical/cipher/ui/button";
import { Icon } from "@infisical/cipher/ui/icon";
import { Progress } from "@infisical/cipher/ui/progress";
import type { SidebarProps } from "@infisical/cipher/ui/sidebar";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { Gauge } from "lucide-react";

import type { TAgentVaultAccess } from "@app/hooks/api/agentVault/types";

import { useV4Adapter } from "../../data/adapters";
import type { ShellLocation } from "../../shell/location";
import { BilledUsageMeter } from "../free-usage/billed-usage-meter";
import { formatFreeUsageSummary } from "../free-usage/free-usage-format";
import { FreeUsageMeter } from "../free-usage/free-usage-meter";
import { useAgentVaultBilledUsage } from "../free-usage/use-billed-usage";
import {
  AgentVaultSetupStep,
  type TAgentVaultSetupProgress,
  useAgentVaultSetupProgress,
  useOpenAgentVaultSetupStep
} from "./setup-progress";

const TITLE = "Get started";

type Step = {
  step: AgentVaultSetupStep;
  title: string;
  description: string;
  isComplete: boolean;
  isBlocked?: boolean;
};

const proxyStepDescription = ({
  hasProxy,
  hasMcpGateway,
  hasConnectedProxyOrMcpGateway
}: Pick<
  TAgentVaultSetupProgress,
  "hasProxy" | "hasMcpGateway" | "hasConnectedProxyOrMcpGateway"
>) => {
  if (!hasConnectedProxyOrMcpGateway && hasProxy)
    return "Waiting for your proxy to connect. Start it with its proxy token where agent traffic leaves your network.";
  if (!hasConnectedProxyOrMcpGateway && hasMcpGateway)
    return "Waiting for your MCP gateway to connect. Start it with its MCP gateway token.";
  return "Use a proxy for agents, or an MCP gateway for apps like Claude and ChatGPT.";
};

const setupSteps = ({
  hasProxy,
  hasMcpGateway,
  hasConnectedProxyOrMcpGateway,
  newestBundle,
  hasService,
  hasSession
}: TAgentVaultSetupProgress): Step[] => [
  {
    step: AgentVaultSetupStep.Proxy,
    title: "Set up a proxy or MCP gateway",
    description: proxyStepDescription({ hasProxy, hasMcpGateway, hasConnectedProxyOrMcpGateway }),
    isComplete: hasConnectedProxyOrMcpGateway
  },
  {
    step: AgentVaultSetupStep.AccessBundle,
    title: "Create an access bundle",
    description: "A bundle groups the services an agent can reach.",
    isComplete: Boolean(newestBundle)
  },
  {
    step: AgentVaultSetupStep.Service,
    title: "Add a service",
    description: "Name an API the agent can call and the credential to attach.",
    isComplete: hasService,
    isBlocked: !newestBundle
  },
  {
    step: AgentVaultSetupStep.Session,
    title: "Create a session",
    description: "Get a token an agent runs with.",
    isComplete: hasSession,
    isBlocked: !newestBundle
  }
];

const SetupChecklist = ({
  orgId,
  projectId,
  progress,
  steps
}: {
  orgId: string;
  projectId: string;
  progress: TAgentVaultSetupProgress;
  steps: Step[];
}) => {
  const openStep = useOpenAgentVaultSetupStep(orgId, projectId, progress);
  const { completedCount } = progress;

  return (
    <section
      aria-label={TITLE}
      className="flex flex-col gap-3 border border-[color:var(--cipher-line-soft)] bg-[color:var(--cipher-surface)] p-3"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <Progress
            value={completedCount}
            max={steps.length}
            label={TITLE}
            valueLabel={`${completedCount} of ${steps.length}`}
          />
        </div>
        <Tooltip content="Hide setup steps" side="right">
          <Button
            variant="ghost"
            size="icon-xs"
            icon="x"
            iconOnly
            aria-label="Hide setup steps"
            onClick={progress.dismiss}
          />
        </Tooltip>
      </div>
      <ol className="m-0 -mx-1.5 flex list-none flex-col p-0">
        {steps.map((step) => {
          const isNext = step.step === progress.nextStep;
          let markerClass = "border-[color:var(--cipher-line)]";
          if (step.isComplete)
            markerClass =
              "border-[color:var(--cipher-ink)] bg-[color:var(--cipher-ink)] text-[color:var(--cipher-surface)]";
          else if (isNext) markerClass = "border-[color:var(--cipher-ink)]";
          return (
            <li key={step.step}>
              <button
                type="button"
                disabled={step.isComplete || step.isBlocked}
                onClick={() => openStep(step.step)}
                className="flex w-full min-w-0 items-start gap-2 px-1.5 py-1.5 text-left text-xs hover:bg-[color:var(--cipher-hover)] focus-visible:outline-2 focus-visible:outline-[color:var(--cipher-ink)] disabled:hover:bg-transparent"
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 inline-flex size-3 flex-none items-center justify-center border ${markerClass}`}
                >
                  {step.isComplete && <Icon name="check" size={10} />}
                </span>
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span
                    className={`[overflow-wrap:anywhere] ${isNext ? "font-medium text-foreground" : "text-muted-foreground"}`}
                  >
                    <span className="sr-only">{step.isComplete ? "Done: " : "To do: "}</span>
                    {step.title}
                  </span>
                  {isNext && <span className="text-muted-foreground">{step.description}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
};

const usageIndicator = (access?: TAgentVaultAccess): SidebarProps["footerIndicator"] => {
  if (access?.state === "limit-reached") return "bad";
  return access?.warn ? "warn" : undefined;
};

export const useAgentVaultSetupSidebar = (
  orgId: string,
  at: ShellLocation
): Pick<
  SidebarProps,
  "footer" | "footerIcon" | "footerLabel" | "footerIndicator" | "footerItems"
> => {
  const projectId = at.level === "agent-vault" ? at.projectId : undefined;
  const progress = useAgentVaultSetupProgress(orgId, projectId ?? "");
  const { data: access } = useV4Adapter("agentVaultSettings").useAccess(orgId, Boolean(projectId));
  const billedUsage = useAgentVaultBilledUsage(orgId, Boolean(projectId));
  if (!projectId) return {};

  const freeUsage = access?.freeUsage;
  const restore: Pick<SidebarProps, "footerItems"> = progress.canRestore
    ? {
        footerItems: [
          {
            id: "agent-vault-setup-steps",
            label: "Setup steps",
            icon: "list-checks",
            onClick: progress.restore
          }
        ]
      }
    : {};
  const steps = !progress.canRestore && progress.isVisible ? setupSteps(progress) : null;
  if (!steps && !freeUsage && !billedUsage) return restore;

  let usageLabel = "";
  if (freeUsage) usageLabel = `Free Agent Vault requests: ${formatFreeUsageSummary(freeUsage)}`;
  else if (billedUsage)
    usageLabel = `Agent Vault: ${billedUsage.requests.toLocaleString("en-US")} brokered requests this billing period`;
  return {
    ...restore,
    footer: (
      <div className="flex flex-col gap-2">
        {steps && (
          <SetupChecklist orgId={orgId} projectId={projectId} progress={progress} steps={steps} />
        )}
        <FreeUsageMeter orgId={orgId} />
        <BilledUsageMeter orgId={orgId} usage={billedUsage} />
      </div>
    ),
    footerIcon: steps ? "list-checks" : Gauge,
    footerIndicator: usageIndicator(access),
    footerLabel: steps
      ? [`${TITLE}, ${progress.completedCount} of ${steps.length} done`, usageLabel]
          .filter(Boolean)
          .join(". ")
      : usageLabel
  };
};
