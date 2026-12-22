import { type ReactNode } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Icon } from "@infisical/cipher/ui/icon";
import { Tile } from "@infisical/cipher/ui/item";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Heading, SmallText } from "@infisical/cipher/ui/text";

import {
  AGENT_VAULT_MCP_TEMPLATES,
  type AgentVaultTemplate
} from "@app/helpers/agentVaultTemplates";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { ProviderIcon } from "../../components/provider-icon";
import { nameList } from "../resources/agent-vault-utils";
import { HomeStep, HomeStepState, type THomeSetupStep } from "./home-setup";

import css from "./home.module.css";

const QUICK_TEMPLATE_KEYS = [
  "linear-mcp",
  "github-mcp",
  "notion-mcp",
  "sentry-mcp",
  "atlassian-mcp"
];
const QUICK_TEMPLATES = QUICK_TEMPLATE_KEYS.flatMap(
  (key) => AGENT_VAULT_MCP_TEMPLATES.find((template) => template.key === key) ?? []
);

// Every tile here is an MCP server, so repeating it on each one says nothing.
const withoutMcp = (text: string) => text.replace(/ MCP$/, "").replace(/ as MCP tools\.$/, "");

const SHOWN_NAMES = 3;

const addedText = (services: TAgentVaultService[], totalCount: number) => {
  const names = services.slice(0, SHOWN_NAMES).map((service) => service.name);
  const more = totalCount - names.length;
  return `${nameList(more > 0 ? [...names, `${more} more`] : names)} added.`;
};

type TStepContent = {
  title: string;
  description?: string;
  action?: ReactNode;
  children?: ReactNode;
};

const Step = ({
  number,
  state,
  title,
  description,
  action,
  children
}: TStepContent & { number: number; state: HomeStepState }) => (
  <li className={css.step}>
    <span className={css.marker} data-state={state} aria-hidden>
      {state === HomeStepState.Done ? <Icon name="check" size={14} /> : number}
    </span>
    <Stack gap={16} className={css.stepBody}>
      <Inline gap={12} justify="between" align="start">
        <Stack gap={2}>
          <Heading
            level={3}
            size="subsection"
            className={state === HomeStepState.Later ? css.later : undefined}
          >
            {state === HomeStepState.Done && <span className="sr-only">Done: </span>}
            {title}
          </Heading>
          {description && <SmallText muted>{description}</SmallText>}
        </Stack>
        {action}
      </Inline>
      {children}
    </Stack>
  </li>
);

const AddServiceTiles = ({ onAdd }: { onAdd: (template?: AgentVaultTemplate) => void }) => (
  <Grid columns={3} min="tile" gap={8}>
    {QUICK_TEMPLATES.map((template) => (
      <Tile
        key={template.key}
        layout="stacked"
        title={withoutMcp(template.name)}
        description={withoutMcp(template.description)}
        media={<ProviderIcon icon={template.image} alt="" size="md" />}
        onClick={() => onAdd(template)}
      />
    ))}
    <Tile
      layout="stacked"
      title="Something else"
      description="Any MCP server, API or database"
      media={<Icon name="plus" size={16} />}
      onClick={() => onAdd()}
    />
  </Grid>
);

export const SetupSteps = ({
  steps,
  services,
  serviceCount,
  onAddService,
  signInList,
  signInDescription,
  connectAgent,
  isConnectBlocked
}: {
  steps: THomeSetupStep[];
  services: TAgentVaultService[];
  serviceCount: number;
  onAddService: (template?: AgentVaultTemplate) => void;
  signInList: ReactNode;
  signInDescription: string;
  connectAgent: ReactNode;
  /** connectAgent then says what is missing, so the step leaves its own description out. */
  isConnectBlocked: boolean;
}) => {
  const stateOf = (step: HomeStep) => steps.find((entry) => entry.step === step)?.state;
  const contents: Record<HomeStep, TStepContent> = {
    [HomeStep.AddService]:
      stateOf(HomeStep.AddService) === HomeStepState.Done
        ? {
            title: "Add a service",
            description: addedText(services, serviceCount),
            action: (
              <Button variant="ghost" size="sm" icon="plus" onClick={() => onAddService()}>
                Add another
              </Button>
            )
          }
        : {
            title: "Add a service",
            description:
              "Pick something your agents should be able to use. You can add more later.",
            children: <AddServiceTiles onAdd={onAddService} />
          },
    [HomeStep.SignIn]: {
      title: "Connect your accounts",
      description: signInDescription,
      children: signInList
    },
    [HomeStep.ConnectAgent]:
      stateOf(HomeStep.ConnectAgent) === HomeStepState.Later
        ? {
            title: "Connect an agent",
            description: serviceCount
              ? "Connect at least one account first, so your agent has something to use."
              : undefined
          }
        : {
            title: "Connect an agent",
            description: isConnectBlocked
              ? undefined
              : "Pick where you work. It signs in as you, so there are no keys to copy.",
            children: connectAgent
          }
  };
  if (steps.length === 1) {
    const { title, description, children } = contents[steps[0].step];
    return (
      <Card title={title} description={description}>
        {children}
      </Card>
    );
  }
  return (
    <Card title="Get started">
      <ol className={css.steps}>
        {steps.map(({ step, state }, index) => (
          <Step key={step} number={index + 1} state={state} {...contents[step]} />
        ))}
      </ol>
    </Card>
  );
};
