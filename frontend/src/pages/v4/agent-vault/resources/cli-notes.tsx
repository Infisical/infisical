import { useEffect, useState } from "react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger
} from "@infisical/cipher/ui/accordion";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { CodeBlock } from "@infisical/cipher/ui/code-block";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { Heading, Text } from "@infisical/cipher/ui/text";
import { ToggleGroup, ToggleGroupItem } from "@infisical/cipher/ui/toggle-group";
import { useNavigate, useRouterState } from "@tanstack/react-router";

// Prototype only: how the CLI would work with access tokens. None of it is built.

// A step is either a command or a place in the dashboard.
type TStep = { title: string; code?: string; path?: string; note?: string };
type TDeciding = { title: string; text: string; code?: string };
type TGuide = {
  value: string;
  label: string;
  lede: string;
  steps: TStep[];
  today: { text: string; code: string };
  deciding: TDeciding[];
};

const GUIDES: TGuide[] = [
  {
    value: "machine",
    label: "My machine",
    lede: "An agent in your terminal uses an access token. You choose what the token can reach when you create it.",
    steps: [
      {
        title: "Create an access token",
        path: "Agents → Connect an agent → Access token",
        note: "Pick the services and skills this agent needs."
      },
      {
        title: "Save it on your machine once",
        code: "$ infisical agent-vault login --token avt_9f2c…c6f0"
      },
      {
        title: "Start your agent",
        code: "$ infisical agent-vault run -- claude\n\n# Group runs under a scope, up to 3 segments, such as Claude Code's own session ID\n$ ID=$(uuidgen)\n$ infisical agent-vault run --scope $ID -- claude --session-id $ID",
        note: "Each run shows up in the agent's activity, and runs with the same scope are grouped. Keep secrets and personal data out of scopes. Revoking the token stops the agent."
      }
    ],
    today: {
      text: "Today you create a session in the dashboard and paste its session token for every run. Session tokens and access bundles go away. Your own Infisical login isn't enough to run an agent: without a token, run stops and points you to Agents.",
      code: "$ infisical agent-vault run --session-token <session-token> -- claude"
    },
    deciding: [
      {
        title: "Log in through the browser",
        text: "Like gh auth login: the CLI opens the service picker, so the token never passes through your clipboard.",
        code: "$ infisical agent-vault login --name laptop-claude-code\nOpen https://app.infisical.com/agent-vault/login\nand enter code WDJB-MJHT"
      },
      {
        title: "Several tokens on one machine",
        text: "Profiles keep one token per agent, and each run picks one or asks.",
        code: "$ infisical agent-vault run --profile review -- codex"
      },
      {
        title: "Where the token is kept",
        text: "A file in ~/.infisical/agent-vault, or the OS keychain."
      },
      {
        title: "How run finds the proxy",
        text: "Today it needs --proxy or INFISICAL_AGENT_VAULT_PROXY_ADDRESS. login could save the project's proxy with the token."
      }
    ]
  },
  {
    value: "code",
    label: "From code",
    lede: "CI and sandbox orchestrators use a machine identity. It creates a short-lived access token for each run, so the agent never holds anything long-lived.",
    steps: [
      {
        title: "Log in as the machine identity",
        code: "$ infisical login --method=kubernetes --machine-identity-id <id>",
        note: "Kubernetes, AWS, OIDC or a client secret. Its grants cap what every token can reach."
      },
      {
        title: "Create a token for the run",
        code: "$ TOKEN=$(infisical agent-vault tokens create \\\n    --agent nightly-evals --name run-8f2a \\\n    --service github-api --service sentry --ttl 1h --plain)",
        note: "List only the services this run needs. Tokens that share an agent name show as one agent."
      },
      {
        title: "Start the agent with it, then revoke it",
        code: "$ INFISICAL_AGENT_VAULT_TOKEN=$TOKEN infisical agent-vault run \\\n    --scope nightly/eval-43/attempt-1 -- claude\n$ infisical agent-vault tokens revoke run-8f2a",
        note: "The agent stays one row in Agents however many tokens it makes. Each token is listed under it with its status, and its activity stays for as long as its logs are kept."
      }
    ],
    today: {
      text: "Today your code creates a session from an access bundle and hands the agent a session token. The flow is the same; the access token replaces the session token, and a list of services replaces the bundle.",
      code: "$ infisical agent-vault run --access-bundle coding-agent \\\n    --client-id <client-id> --client-secret <client-secret> -- claude"
    },
    deciding: [
      {
        title: "Default expiry for a run's token",
        text: "A short default covers an orchestrator that crashes before it revokes."
      },
      {
        title: "A token revoked mid-run",
        text: "What the running agent sees, and whether run exits."
      }
    ]
  },
  {
    value: "users",
    label: "For my users",
    lede: "A bot or task runner starts an agent for the person who asked. The agent uses that person's own sign-ins and never gets more than they have.",
    steps: [
      {
        title: "Let the machine identity act for people",
        path: "Access control → Machine identities → Delegation",
        note: "An admin picks the users or groups. This is the same as today."
      },
      {
        title: "Create a token for the person's run",
        code: "$ TOKEN=$(infisical agent-vault tokens create \\\n    --on-behalf-of akhil@acme.dev \\\n    --agent apollo \\\n    --service linear-mcp --service notion-mcp --ttl 15m --plain)"
      },
      {
        title: "Start the agent with it",
        code: "$ INFISICAL_AGENT_VAULT_TOKEN=$TOKEN infisical agent-vault run \\\n    --scope chat/e91c4a7d-5b20-4f8e-a316-0d9b2c6e7f14 -- claude",
        note: "The token belongs to the machine identity. Admins see and revoke it in Agents; the person doesn't see it."
      }
    ],
    today: {
      text: "It works the way sessions on behalf of users work today. The bot gets an access token where it used to get a session token.",
      code: '$ curl -X POST …/api/v1/agent-vault/sessions \\\n    -d \'{"accessBundle": "support", "onBehalfOf": "akhil@acme.dev"}\''
    },
    deciding: []
  }
];

const Step = ({ index, step }: { index: number; step: TStep }) => (
  <Inline gap={12} align="start" wrap={false}>
    <Badge tone="outline">{index}</Badge>
    <Stack gap={8} style={{ flex: 1, minWidth: 0 }}>
      <Text>
        <strong>{step.title}</strong>
      </Text>
      {step.path && <Text>In Infisical: {step.path}</Text>}
      {step.code && <CodeBlock label="Terminal" format="plain" code={step.code} />}
      {step.note && <Text muted>{step.note}</Text>}
    </Stack>
  </Inline>
);

const Guide = ({ guide }: { guide: TGuide }) => (
  <Stack gap={24}>
    <Text muted>{guide.lede}</Text>
    <Stack gap={20}>
      {guide.steps.map((step, index) => (
        <Step key={step.title} index={index + 1} step={step} />
      ))}
    </Stack>
    <Accordion type="multiple">
      <AccordionItem value="today">
        <AccordionTrigger>What&apos;s different from today</AccordionTrigger>
        <AccordionContent>
          <Stack gap={12}>
            <Text>{guide.today.text}</Text>
            <CodeBlock label="Today" format="plain" code={guide.today.code} />
          </Stack>
        </AccordionContent>
      </AccordionItem>
      {guide.deciding.length > 0 && (
        <AccordionItem value="deciding">
          <AccordionTrigger>Still deciding ({guide.deciding.length})</AccordionTrigger>
          <AccordionContent>
            <Stack gap={16}>
              {guide.deciding.map((item) => (
                <Stack key={item.title} gap={8}>
                  <Text>
                    <strong>{item.title}</strong>
                  </Text>
                  <Text muted>{item.text}</Text>
                  {item.code && <CodeBlock label="Terminal" format="plain" code={item.code} />}
                </Stack>
              ))}
            </Stack>
          </AccordionContent>
        </AccordionItem>
      )}
    </Accordion>
  </Stack>
);

const MEMBER_SCENARIO = "agent-vault-member";

// Prototype: flips the demo between an admin and a member of the project, which the demo reads from ?scenario=.
const VIEW_KEY = "agentVaultDemoView";

const readView = () => {
  try {
    return window.localStorage.getItem(VIEW_KEY) === "member" ? "member" : "admin";
  } catch {
    return "admin";
  }
};

const storeView = (view: string) => {
  try {
    window.localStorage.setItem(VIEW_KEY, view);
  } catch {
    // Storage can be blocked; the view then lasts only until the next link drops ?scenario=.
  }
};

const withView = (pathname: string, searchStr: string, view: string) => {
  const search = new URLSearchParams(searchStr);
  if (view === "member") search.set("scenario", MEMBER_SCENARIO);
  else search.delete("scenario");
  const query = search.toString();
  return `${pathname}${query ? `?${query}` : ""}`;
};

// Prototype: flips the demo between an admin and a member of the project. The demo reads the role from
// ?scenario=, which sidebar links drop, so the chosen view is remembered and put back on every page.
const ViewAsSwitch = () => {
  const navigate = useNavigate();
  const location = useRouterState({ select: (state) => state.location });
  const isMember = (location.search as { scenario?: unknown }).scenario === MEMBER_SCENARIO;
  useEffect(() => {
    if (readView() === "member" && !isMember)
      navigate({ href: withView(location.pathname, location.searchStr, "member"), replace: true });
  }, [location.pathname, location.searchStr, isMember, navigate]);
  const switchTo = (view: string) => {
    storeView(view);
    navigate({ href: withView(location.pathname, location.searchStr, view) });
  };
  return (
    <ToggleGroup
      type="single"
      aria-label="View as"
      value={isMember ? "member" : "admin"}
      onValueChange={(next) => {
        if (next) switchTo(next);
      }}
    >
      <ToggleGroupItem value="admin">View as admin</ToggleGroupItem>
      <ToggleGroupItem value="member">View as member</ToggleGroupItem>
    </ToggleGroup>
  );
};

export const CliNotes = () => {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState(GUIDES[0].value);
  const guide = GUIDES.find((entry) => entry.value === tab) ?? GUIDES[0];
  return (
    <>
      <div style={{ position: "fixed", right: 24, bottom: 24, zIndex: 40 }}>
        <Inline gap={8} align="center" wrap={false}>
          <ViewAsSwitch />
          <Button variant="outline" icon="terminal" onClick={() => setOpen(true)}>
            Using the CLI
          </Button>
        </Inline>
      </div>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent size="lg">
          <SheetHeader>
            <SheetTitle badges={<Badge tone="warn">Prototype</Badge>}>Using the CLI</SheetTitle>
            <SheetDescription>
              How agents get access from the command line. None of this is built yet.
            </SheetDescription>
          </SheetHeader>
          <SheetBody>
            <Stack gap={20}>
              <Stack gap={8}>
                <Heading level={3} size="subsection">
                  Where does your agent run?
                </Heading>
                <Tabs
                  label="Where does your agent run?"
                  variant="segmented"
                  value={tab}
                  onValueChange={setTab}
                  tabs={GUIDES.map((entry) => ({ value: entry.value, label: entry.label }))}
                />
              </Stack>
              <Guide key={guide.value} guide={guide} />
            </Stack>
          </SheetBody>
        </SheetContent>
      </Sheet>
    </>
  );
};
