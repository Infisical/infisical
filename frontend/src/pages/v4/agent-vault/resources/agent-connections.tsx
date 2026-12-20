import { type ReactNode, useRef, useState, useSyncExternalStore } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Detail, DetailLabel, DetailValue } from "@infisical/cipher/ui/detail";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Media, Tile } from "@infisical/cipher/ui/item";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Select } from "@infisical/cipher/ui/select";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Snippet } from "@infisical/cipher/ui/snippet";
import { Meta, Text } from "@infisical/cipher/ui/text";
import { ToggleGroup, ToggleGroupItem } from "@infisical/cipher/ui/toggle-group";
import { Link, useNavigate, useParams } from "@tanstack/react-router";

import {
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import type {
  TAgentVaultMcpApp,
  TAgentVaultProjectService,
  TAgentVaultSkill
} from "@app/hooks/api/agentVault/types";

import { useProjectPermission } from "../../access/permissions";
import { saved, toast } from "../../access/toast";
import { ProviderIcon } from "../../components/provider-icon";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { ServicesField, SkillsField } from "../AgentVaultSessionsPage/create-session-sheet";
import { AgentActivity } from "./agent-activity";
import { AgentSetup } from "./agent-setup";
import { McpGatewayConnectBody, useAgentVaultMcpEndpoints } from "./connect-app-button";
import { connectionsText, IdentityLink, useConnectionCounts } from "./cross-links";
import type { TDemoActivity } from "./demo-activity";
import { serviceMedia } from "./shared";

// Prototype only: access tokens live in memory until the backend has them.
export const PROTOTYPE_ME = "Saif Rahman";

export type TAccessToken = {
  id: string;
  name: string;
  owner: string;
  // A machine identity's tokens are the ones its code creates for each run.
  ownerIsMachine?: boolean;
  // Set when a machine identity created the token for a person's agent.
  onBehalfOf?: string;
  allServices: boolean;
  allSkills: boolean;
  services: string[];
  skills: string[];
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  // Set once the token is revoked. It stays listed, read-only, for as long as its logs are kept.
  revokedAt?: string;
  // Prototype: whose model the agent calls, for its demo log.
  model?: "anthropic" | "openai";
  runs: TRun[];
};

// One launch of the agent. The caller groups runs with `--scope a/b/c` (up to 3 segments); without one, a run stands
// on its own.
export type TRun = {
  id: string;
  path: string[];
  startedAt: string;
  endedAt: string | null;
  requests: number;
};

export type TAgentStatus = "active" | "revoked" | "expired";

export const tokenStatus = (token: TAccessToken): TAgentStatus => {
  if (token.revokedAt) return "revoked";
  if (token.expiresAt && Date.parse(token.expiresAt) < Date.now()) return "expired";
  return "active";
};

export const AGENT_STATUS_LABEL: Record<TAgentStatus, string> = {
  active: "Active",
  revoked: "Revoked",
  expired: "Expired"
};

const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const run = (
  index: number,
  path: string,
  startedMinutesAgo: number,
  // Null while the run is still going.
  minutes: number | null,
  requests: number
): TRun => ({
  id: `e1000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  path: path ? path.split("/") : [],
  startedAt: minutesAgo(startedMinutesAgo),
  endedAt: minutes === null ? null : minutesAgo(startedMinutesAgo - minutes),
  requests
});

const DAY_MINUTES = 60 * 24;

// Prototype: one scenario per agent. Claude Code and Codex scope each run by their own session ID, Apollo by Slack
// thread, and the nightly evals by eval and attempt.
let tokens: TAccessToken[] = [
  {
    id: "7c1e4a52-9b3d-4f6a-8e21-5d0c3a7b9f14",
    name: "saif-macbook",
    owner: PROTOTYPE_ME,
    allServices: false,
    allSkills: true,
    services: ["github-api", "sentry", "datadog-us5", "orders-db"],
    skills: [],
    model: "anthropic",
    createdAt: minutesAgo(DAY_MINUTES * 21),
    expiresAt: daysFromNow(69),
    lastUsedAt: minutesAgo(1),
    runs: [
      run(1, "7f3a9c2e-41b8-4d0a-9e57-2c6b1d8f4a03", 25, null, 214),
      // The same Claude Code session, resumed: a second run under one scope.
      run(2, "7f3a9c2e-41b8-4d0a-9e57-2c6b1d8f4a03", 60 * 5, 40, 380),
      run(3, "0c94d6a1-e27f-4b58-a3c0-58e2b9f1d764", DAY_MINUTES + 180, 80, 610),
      run(4, "41f8c2b6-7d09-4e3a-95b1-c6e2a8d0f317", DAY_MINUTES * 3, 125, 920),
      // Started before Saif added --scope, so it stands on its own.
      run(5, "", DAY_MINUTES * 5, 7, 41)
    ]
  },
  {
    id: "9d2c7e41-3a6b-4f80-b1d5-6e9a2c4f8b37",
    name: "adrian-codex",
    owner: "Adrian Kahali",
    allServices: false,
    allSkills: false,
    services: ["github-api", "sentry"],
    skills: [],
    model: "openai",
    createdAt: minutesAgo(DAY_MINUTES * 9),
    expiresAt: daysFromNow(21),
    lastUsedAt: minutesAgo(76),
    runs: [
      run(10, "0193a4f2-6b1e-7c08-9d2a-5e7f1b3c8a64", 90, 14, 122),
      run(11, "0193a1c7-2e5d-7b94-8f0c-3a6d9e2b1f57", DAY_MINUTES + 60, 52, 540)
    ]
  },
  {
    id: "5e8b1f37-c2a4-4d69-9b03-a7d4e2f6c158",
    name: "maidul-old-laptop",
    owner: "Maidul Islam",
    allServices: false,
    allSkills: false,
    services: ["github-api", "internal-billing"],
    skills: [],
    model: "anthropic",
    createdAt: minutesAgo(DAY_MINUTES * 40),
    expiresAt: daysFromNow(50),
    lastUsedAt: minutesAgo(DAY_MINUTES * 3 + 35),
    revokedAt: minutesAgo(DAY_MINUTES * 3),
    runs: [run(20, "", DAY_MINUTES * 3 + 90, 55, 410), run(21, "", DAY_MINUTES * 4, 22, 160)]
  },
  {
    // Apollo answers in Slack threads and in its own chat. It keeps one token and runs once per message, scoping each
    // run by where it answered: a Slack thread, or a conversation in its chat.
    id: "f61a2d84-7c3e-4b15-8e9a-2d5c7b1f4e60",
    name: "apollo-prod",
    owner: "apollo",
    ownerIsMachine: true,
    allServices: false,
    allSkills: false,
    services: ["zendesk", "orders-db", "stripe-test"],
    skills: ["refund-lookup"],
    model: "anthropic",
    createdAt: minutesAgo(DAY_MINUTES * 17),
    expiresAt: null,
    lastUsedAt: minutesAgo(1),
    runs: [
      run(30, "slack/C07QK2M4ZP/1797652134.004100", 1, null, 36),
      run(31, "slack/C07QK2M4ZP/1797652134.004100", 9, 2, 42),
      run(32, "slack/C07QK2M4ZP/1797652134.004100", 14, 3, 30),
      run(33, "slack/C07QK2M4ZP/1797648502.001900", 60, 4, 54),
      run(34, "slack/C07QK2M4ZP/1797648502.001900", 85, 5, 60),
      run(35, "slack/C07QK2M4ZP/1797566311.007300", DAY_MINUTES - 60, 6, 48),
      run(36, "slack/C05HX9B1RT/1797561047.000200", DAY_MINUTES + 30, 4, 40),
      run(37, "slack/C05HX9B1RT/1797561047.000200", DAY_MINUTES + 50, 2, 24),
      run(38, "chat/6a1f0e2b-93c4-4d1e-8b7a-2f5c9d0e4a18", 35, 6, 48),
      run(39, "chat/6a1f0e2b-93c4-4d1e-8b7a-2f5c9d0e4a18", 50, 3, 30),
      run(41, "chat/b27d5c80-1e6f-4a93-9c2d-7e4b1a8f3c65", DAY_MINUTES * 2, 9, 66)
    ]
  },
  {
    // Akhil is signed in to Apollo's chat, so Apollo works on his behalf there: a short-lived token that can reach only
    // what both of them can.
    id: "e05d9c3a-6b27-48f1-9a4e-c7f2b8d61035",
    name: "akhil-chat",
    owner: "apollo",
    ownerIsMachine: true,
    onBehalfOf: "Akhil",
    allServices: false,
    allSkills: false,
    services: ["zendesk", "orders-db"],
    skills: [],
    model: "anthropic",
    createdAt: minutesAgo(5),
    expiresAt: minutesFromNow(55),
    lastUsedAt: minutesAgo(1),
    runs: [run(40, "chat/e91c4a7d-5b20-4f8e-a316-0d9b2c6e7f14", 5, null, 30)]
  },
  {
    // The nightly evals make a short-lived token per attempt and let it expire; the last two nights still show.
    id: "4a7f2c8e-d315-4b96-8c0a-f6e1b3d9a572",
    name: "run-8f2a",
    owner: "nightly-evals",
    ownerIsMachine: true,
    allServices: false,
    allSkills: false,
    services: ["github-api", "sentry"],
    skills: [],
    model: "anthropic",
    createdAt: minutesAgo(12),
    expiresAt: minutesFromNow(48),
    lastUsedAt: minutesAgo(3),
    runs: [run(50, "nightly/eval-43/attempt-1", 12, null, 143)]
  },
  {
    id: "8b3e6d21-f4a9-4c07-b5e2-91c7a3d8f046",
    name: "run-8f2c",
    owner: "nightly-evals",
    ownerIsMachine: true,
    allServices: false,
    allSkills: false,
    services: ["github-api", "sentry"],
    skills: [],
    model: "anthropic",
    createdAt: minutesAgo(DAY_MINUTES - 100),
    expiresAt: minutesAgo(DAY_MINUTES - 160),
    lastUsedAt: minutesAgo(DAY_MINUTES - 130),
    runs: [run(51, "nightly/eval-42/attempt-2", DAY_MINUTES - 100, 30, 388)]
  },
  {
    id: "2c9f4a71-d8e3-4b56-a0c2-6e1b9d7f3a85",
    name: "run-8e90",
    owner: "nightly-evals",
    ownerIsMachine: true,
    allServices: false,
    allSkills: false,
    services: ["github-api", "sentry"],
    skills: [],
    model: "anthropic",
    createdAt: minutesAgo(DAY_MINUTES - 40),
    expiresAt: minutesAgo(DAY_MINUTES - 100),
    lastUsedAt: minutesAgo(DAY_MINUTES - 55),
    runs: [run(52, "nightly/eval-42/attempt-1", DAY_MINUTES - 40, 15, 207)]
  }
];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useAccessTokens = () => useSyncExternalStore(subscribe, () => tokens);

// Prototype: what a session keeps about the token it ran under. The token can be edited or gone by the time someone
// reads the session, so the session can't just link to it. `tokenId` is set only while the token still exists.
export type TSessionConnection = { name: string; services: string[]; tokenId?: string };

// Prototype: which token a demo session ran under. The demo's sessions and the prototype's tokens share IDs
// loosely, so the owner has to match too, and any other session of someone who holds tokens is pinned to one of
// theirs, picked from its ID. The Sessions list, its filters and the session panel all use this one rule.
export const tokenOfSession = (all: TAccessToken[], sessionId: string, owner: string) => {
  const exact = all.find(
    (entry) => entry.owner === owner && entry.runs.some((entryRun) => entryRun.id === sessionId)
  );
  const owned = all.filter((entry) => entry.owner === owner);
  const seed = [...sessionId].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return exact ?? (owned.length ? owned[seed % owned.length] : undefined);
};

export const useSessionConnection = (
  sessionId: string,
  owner: string,
  fallback: { name: string; services: string[] }
): TSessionConnection => {
  const token = tokenOfSession(useAccessTokens(), sessionId, owner);
  if (!token) return fallback;
  return { name: token.name, services: token.services, tokenId: token.id };
};
const addToken = (token: TAccessToken) => {
  tokens = [token, ...tokens];
  emit();
};
export const revokeAccessToken = (id: string) => {
  const revokedAt = new Date().toISOString();
  tokens = tokens.map((token) =>
    token.id === id
      ? {
          ...token,
          revokedAt,
          runs: token.runs.map((entry) => ({ ...entry, endedAt: entry.endedAt ?? revokedAt }))
        }
      : token
  );
  emit();
};
export type TAccess = Pick<TAccessToken, "allServices" | "allSkills" | "services" | "skills">;

const updateTokenAccess = (id: string, access: TAccess) => {
  tokens = tokens.map((token) => (token.id === id ? { ...token, ...access } : token));
  emit();
};

// Prototype: what each app connected through an MCP gateway may use. An app starts with everything its member has.
// Prototype: which MCP services each demo app calls through the gateway, and when it was last used. An MCP gateway
// only carries MCP services, so these are the only services an app's activity can show.
const DEMO_APPS: Record<string, { services: string[]; lastUsedMinutesAgo: number }> = {
  Claude: { services: ["linear-mcp", "notion-mcp"], lastUsedMinutesAgo: 4 },
  ChatGPT: { services: ["notion-mcp", "gmail-mcp"], lastUsedMinutesAgo: 180 },
  Goose: { services: ["linear-mcp"], lastUsedMinutesAgo: DAY_MINUTES + 300 }
};

const ALL_ACCESS: TAccess = { allServices: true, allSkills: true, services: [], skills: [] };
// The demo apps were approved with just their MCP services; skills don't reach an app through an MCP gateway.
let appAccess: Record<string, TAccess> = Object.fromEntries(
  Object.entries(DEMO_APPS).map(([appName, { services }]) => [
    `app:${appName}`,
    { allServices: false, allSkills: false, services, skills: [] }
  ])
);
export const useAppAccess = () => useSyncExternalStore(subscribe, () => appAccess);
// The approval page doesn't know the connection's id yet, so it saves its pick under the app's name.
export const appAccessOf = (all: Record<string, TAccess>, id: string, appName?: string) =>
  all[id] ?? (appName ? all[`app:${appName}`] : undefined) ?? ALL_ACCESS;
const setAppAccess = (id: string, access: TAccess) => {
  appAccess = { ...appAccess, [id]: access };
  emit();
};
export const rememberApprovedAppAccess = (appName: string, access: TAccess) =>
  setAppAccess(`app:${appName}`, access);

// Whether an edit lets the agent reach something it couldn't before. MCP apps only see new tools once they list them
// again, which many do only in a new chat.
const widens = (from: TAccess, to: TAccess) => {
  const grows = (fromAll: boolean, toAll: boolean, fromNames: string[], toNames: string[]) =>
    !fromAll && (toAll || toNames.some((name) => !fromNames.includes(name)));
  return (
    grows(from.allServices, to.allServices, from.services, to.services) ||
    grows(from.allSkills, to.allSkills, from.skills, to.skills)
  );
};

const EXPIRY = [
  { label: "7 days", value: "7" },
  { label: "30 days", value: "30" },
  { label: "90 days", value: "90" },
  { label: "Never", value: "never" }
];

const randomToken = () =>
  `avt_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("")}`;

export const accessText = (token: TAccess) => {
  const services = token.allServices
    ? "All services"
    : `${token.services.length} ${token.services.length === 1 ? "service" : "services"}`;
  if (token.allSkills) return `${services}, all skills`;
  const skills = token.skills.length;
  return skills ? `${services}, ${skills} ${skills === 1 ? "skill" : "skills"}` : services;
};

export const expiryText = (token: TAccessToken) => {
  if (!token.expiresAt) return "Never expires";
  const minutes = Math.round((new Date(token.expiresAt).getTime() - Date.now()) / 60_000);
  if (minutes < 120) return `Expires in ${minutes} min`;
  const days = Math.round(minutes / 1440);
  return `Expires in ${days} ${days === 1 ? "day" : "days"}`;
};

const useResolvedAccess = (projectId: string, token?: TAccess) => {
  const resources = useV4Adapter("agentVaultResources");
  const { data: services } = resources.useServices(projectId, {
    orderBy: "name",
    orderDirection: "asc",
    limit: 100
  });
  const { data: skills } = resources.useSkills(projectId, { limit: 100 });
  return {
    services: (services?.services ?? []).filter((service) =>
      token?.services.includes(service.name)
    ),
    skills: (skills?.skills ?? []).filter((skill) => token?.skills.includes(skill.name))
  };
};

export const AllOrChoose = ({
  label,
  allLabel,
  chooseLabel,
  isAll,
  onChange
}: {
  label: string;
  allLabel: string;
  chooseLabel: string;
  isAll: boolean;
  onChange: (isAll: boolean) => void;
}) => (
  <ToggleGroup
    type="single"
    aria-label={label}
    value={isAll ? "all" : "choose"}
    onValueChange={(next) => {
      if (next) onChange(next === "all");
    }}
  >
    <ToggleGroupItem value="all">{allLabel}</ToggleGroupItem>
    <ToggleGroupItem value="choose">{chooseLabel}</ToggleGroupItem>
  </ToggleGroup>
);

const ServiceAccessFields = ({
  projectId,
  allServices,
  allSkills,
  services,
  skills,
  onAllServicesChange,
  onAllSkillsChange,
  onServicesChange,
  onSkillsChange,
  servicesError
}: {
  projectId: string;
  allServices: boolean;
  allSkills: boolean;
  services: TAgentVaultProjectService[];
  skills: TAgentVaultSkill[];
  onAllServicesChange: (all: boolean) => void;
  onAllSkillsChange: (all: boolean) => void;
  onServicesChange: (services: TAgentVaultProjectService[]) => void;
  onSkillsChange: (skills: TAgentVaultSkill[]) => void;
  servicesError?: string;
}) => (
  <>
    <Field
      label="Services"
      error={allServices ? undefined : servicesError}
      description={
        allServices
          ? "Every service you can use, including ones you're given later."
          : "Only the services you add here."
      }
      wide
    >
      <Stack gap={8}>
        <AllOrChoose
          label="Services"
          allLabel="All my services"
          chooseLabel="Choose services"
          isAll={allServices}
          onChange={onAllServicesChange}
        />
        {!allServices && (
          <ServicesField
            bare
            projectId={projectId}
            value={services}
            error={servicesError}
            onChange={onServicesChange}
          />
        )}
      </Stack>
    </Field>
    <Field
      label="Skills"
      description={
        allSkills
          ? "Every skill you can use, including ones you're given later."
          : "Only the skills you add here."
      }
      wide
    >
      <Stack gap={8}>
        <AllOrChoose
          label="Skills"
          allLabel="All my skills"
          chooseLabel="Choose skills"
          isAll={allSkills}
          onChange={onAllSkillsChange}
        />
        {!allSkills && (
          <SkillsField bare projectId={projectId} value={skills} onChange={onSkillsChange} />
        )}
      </Stack>
    </Field>
  </>
);

export const NewAccessTokenSheet = ({
  projectId,
  open,
  onOpenChange,
  onDone
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: (tokenId: string) => void;
}) => {
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [expiry, setExpiry] = useState("90");
  const [allServices, setAllServices] = useState(true);
  const [allSkills, setAllSkills] = useState(true);
  const [services, setServices] = useState<TAgentVaultProjectService[]>([]);
  const [skills, setSkills] = useState<TAgentVaultSkill[]>([]);
  const [submitted, setSubmitted] = useState(false);
  const [created, setCreated] = useState<{ id: string; value: string; name: string }>();

  const reset = () => {
    setName("");
    setExpiry("90");
    setAllServices(true);
    setAllSkills(true);
    setServices([]);
    setSkills([]);
    setSubmitted(false);
    setCreated(undefined);
  };
  const nameError = submitted && !name.trim() ? "Name the token" : undefined;
  const servicesError =
    submitted && !allServices && services.length === 0 ? "Add at least one service" : undefined;

  const submit = () => {
    setSubmitted(true);
    if (!name.trim() || (!allServices && services.length === 0)) return;
    const id = crypto.randomUUID();
    addToken({
      id,
      name: name.trim(),
      owner: PROTOTYPE_ME,
      allServices,
      allSkills,
      services: allServices ? [] : services.map((service) => service.name),
      skills: allSkills ? [] : skills.map((skill) => skill.name),
      createdAt: new Date().toISOString(),
      expiresAt: expiry === "never" ? null : daysFromNow(Number(expiry)),
      lastUsedAt: null,
      runs: []
    });
    setCreated({ id, value: randomToken(), name: name.trim() });
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <SheetContent
        size={created ? "lg" : "md"}
        // The sheet's own open focus lands after the field's autoFocus, so hand it to the name field here.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          nameRef.current?.focus();
        }}
      >
        <SheetHeader>
          <SheetTitle>{created ? `${created.name} is ready` : "New access token"}</SheetTitle>
          <SheetDescription>
            {created
              ? "Copy the token now. You won't see it again."
              : "An agent using this token reaches only what you allow here."}
          </SheetDescription>
        </SheetHeader>
        <SheetBody>
          {created ? (
            <Stack gap={24}>
              <Field label="Access token" wide>
                <Snippet value={created.value} label="Access token" copyLabel="Copy access token" />
              </Field>
              <AgentSetup token={created.value} projectId={projectId} />
            </Stack>
          ) : (
            <form
              id="new-access-token-form"
              autoComplete="off"
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              <Stack gap={16}>
                <Field
                  label="Name"
                  error={nameError}
                  description="Name it after the agent or machine."
                  wide
                >
                  <Input
                    ref={nameRef}
                    autoFocus
                    placeholder="laptop-claude-code"
                    value={name}
                    invalid={Boolean(nameError)}
                    onChange={(event) => setName(event.target.value)}
                  />
                </Field>
                <Field label="Expires" wide>
                  <Select label="Expires" value={expiry} options={EXPIRY} onChange={setExpiry} />
                </Field>
                <ServiceAccessFields
                  projectId={projectId}
                  allServices={allServices}
                  allSkills={allSkills}
                  services={services}
                  skills={skills}
                  onAllServicesChange={setAllServices}
                  onAllSkillsChange={setAllSkills}
                  onServicesChange={setServices}
                  onSkillsChange={setSkills}
                  servicesError={servicesError}
                />
              </Stack>
            </form>
          )}
        </SheetBody>
        <SheetFooter>
          <Inline gap={8} justify="end">
            {created ? (
              <Button
                onClick={() => {
                  const { id } = created;
                  reset();
                  onOpenChange(false);
                  onDone(id);
                }}
              >
                Done
              </Button>
            ) : (
              <>
                <Button variant="outline" onClick={() => onOpenChange(false)}>
                  Cancel
                </Button>
                <Button variant="accent" type="submit" form="new-access-token-form">
                  Create access token
                </Button>
              </>
            )}
          </Inline>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
};

const EditAccessSheet = ({
  projectId,
  token,
  description,
  onSave,
  onOpenChange
}: {
  projectId: string;
  token: TAccess;
  description: string;
  onSave: (access: TAccess) => void;
  onOpenChange: (open: boolean) => void;
}) => {
  const resolved = useResolvedAccess(projectId, token);
  const [services, setServices] = useState<TAgentVaultProjectService[]>();
  const [skills, setSkills] = useState<TAgentVaultSkill[]>();
  const [allServices, setAllServices] = useState(token.allServices);
  const [allSkills, setAllSkills] = useState(token.allSkills);
  const pickedServices = services ?? resolved.services;
  const pickedSkills = skills ?? resolved.skills;
  return (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent size="md">
        <SheetHeader>
          <SheetTitle>Edit access</SheetTitle>
          <SheetDescription>{description}</SheetDescription>
        </SheetHeader>
        <SheetBody>
          <Stack gap={16}>
            <ServiceAccessFields
              projectId={projectId}
              allServices={allServices}
              allSkills={allSkills}
              services={pickedServices}
              skills={pickedSkills}
              onAllServicesChange={setAllServices}
              onAllSkillsChange={setAllSkills}
              onServicesChange={setServices}
              onSkillsChange={setSkills}
            />
          </Stack>
        </SheetBody>
        <SheetFooter>
          <Inline gap={8} justify="end">
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              variant="accent"
              disabledReason={
                allServices || pickedServices.length ? undefined : "Add at least one service"
              }
              onClick={() => {
                onSave({
                  allServices,
                  allSkills,
                  services: allServices ? [] : pickedServices.map((service) => service.name),
                  skills: allSkills ? [] : pickedSkills.map((skill) => skill.name)
                });
                onOpenChange(false);
              }}
            >
              Save
            </Button>
          </Inline>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
};

const timeOf = (date: Date) =>
  date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });

// When a session started, to the minute: the date alone repeats for every run on the same day.
export const startedText = (iso: string) => {
  const date = new Date(iso);
  const minutes = Math.round((Date.now() - date.getTime()) / 60_000);
  if (minutes < 60) return `${Math.max(minutes, 1)} min ago`;
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (date.toDateString() === today.toDateString()) return `Today, ${timeOf(date)}`;
  if (date.toDateString() === yesterday.toDateString()) return `Yesterday, ${timeOf(date)}`;
  return `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${timeOf(date)}`;
};

const AccessList = ({
  isAll,
  names,
  icon,
  noun,
  mediaOf,
  linkOf
}: {
  isAll: boolean;
  names: string[];
  icon: "proxy" | "book";
  noun: string;
  mediaOf?: (name: string) => ReactNode;
  // Where a chip goes: the service or skill it names.
  linkOf?: (
    name: string
  ) => { to: string; params: Record<string, string>; search: Record<string, string> } | undefined;
}) => {
  if (isAll) return <Text muted>{`All your ${noun}, including ones you're given later.`}</Text>;
  if (!names.length) return <Text muted>{`No ${noun}.`}</Text>;
  return (
    <Inline gap={8} wrap>
      {names.map((name) => (
        <Badge
          key={name}
          tone="soft"
          size="md"
          asChild={Boolean(linkOf?.(name))}
          {...(mediaOf?.(name) ? { media: mediaOf(name) } : { icon })}
        >
          {linkOf?.(name) ? (
            <Link {...(linkOf(name) as Parameters<typeof Link>[0])}>{name}</Link>
          ) : (
            name
          )}
        </Badge>
      ))}
    </Inline>
  );
};

// The same service chips the connection sheet shows, for a session's copy of its access.
export const ServiceChips = ({ projectId, names }: { projectId: string; names: string[] }) => {
  const chipAccess = { allServices: false, allSkills: false, services: names, skills: [] };
  const resolved = useResolvedAccess(projectId, chipAccess);
  const chipLinks = useChipLinks(projectId, chipAccess);
  return (
    <AccessList
      isAll={false}
      names={names}
      icon="proxy"
      noun="services"
      linkOf={chipLinks.service}
      mediaOf={(name) => {
        const service = resolved.services.find((entry) => entry.name === name);
        return service ? serviceMedia(service) : undefined;
      }}
    />
  );
};

export const SkillChips = ({ projectId, names }: { projectId: string; names: string[] }) => {
  const chipAccess = { allServices: false, allSkills: false, services: [], skills: names };
  const chipLinks = useChipLinks(projectId, chipAccess);
  return (
    <AccessList isAll={false} names={names} icon="book" noun="skills" linkOf={chipLinks.skill} />
  );
};

type TConnectionDetail = { label: string; value: ReactNode };

const useChipLinks = (projectId: string, access: TAccess) => {
  const { orgId = "" } = useParams({ strict: false }) as { orgId?: string };
  const resolved = useResolvedAccess(projectId, access);
  return {
    service: (name: string) => {
      const service = resolved.services.find((entry) => entry.name === name);
      return service
        ? {
            to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services"),
            params: { orgId, projectId },
            search: { serviceId: service.id }
          }
        : undefined;
    },
    skill: (name: string) => {
      const skill = resolved.skills.find((entry) => entry.name === name);
      return skill
        ? {
            to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/skills"),
            params: { orgId, projectId },
            search: { skillId: skill.id }
          }
        : undefined;
    }
  };
};

const IdentityValue = ({
  name,
  isMachine,
  onBehalfOf,
  onShowConnections
}: {
  name: string;
  isMachine?: boolean;
  onBehalfOf?: string;
  // Closes the panel and narrows the list to this identity's connections.
  onShowConnections?: () => void;
}) => (
  <Inline gap={8} align="center" wrap={false}>
    <Icon name={isMachine ? "machine" : "user"} label={isMachine ? "Machine identity" : "User"} />
    <Stack gap={0} align="start">
      <IdentityLink name={name} />
      {onBehalfOf && <Text muted>On behalf of {onBehalfOf}</Text>}
      {onShowConnections && <IdentityConnectionsCount name={name} onShow={onShowConnections} />}
    </Stack>
  </Inline>
);

// Under an identity in a connection's panel: how many connections they have, narrowing the list to them.
const IdentityConnectionsCount = ({ name, onShow }: { name: string; onShow: () => void }) => {
  const { orgId = "", projectId = "" } = useParams({ strict: false }) as {
    orgId?: string;
    projectId?: string;
  };
  const counts = useConnectionCounts(orgId, projectId);
  return (
    <Button variant="link" underline="hover" size="sm" onClick={onShow}>
      {connectionsText(counts.byIdentity(name))}
    </Button>
  );
};

const dateTimeText = (iso: string) =>
  new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });

const ConnectionSheet = ({
  projectId,
  connectionId,
  canEdit,
  status,
  title,
  media,
  details,
  access,
  runs,
  activity,
  revokeLabel,
  editDescription,
  onSaveAccess,
  onRevoke,
  onOpenChange
}: {
  projectId: string;
  connectionId: string;
  // Only the connection's owner changes what it can reach. An admin can see and revoke someone else's.
  canEdit: boolean;
  status: TAgentStatus;
  title: string;
  media?: ReactNode;
  details: TConnectionDetail[];
  access: TAccess;
  runs: TRun[];
  activity: TDemoActivity;
  revokeLabel: string;
  editDescription: string;
  onSaveAccess: (access: TAccess) => void;
  onRevoke: () => void;
  onOpenChange: (open: boolean) => void;
}) => {
  const [editing, setEditing] = useState(false);
  const resolved = useResolvedAccess(projectId, access);
  const chipLinks = useChipLinks(projectId, access);
  const { permission } = useProjectPermission(projectId);
  // Activity is an admin view; members see their agents and what each can reach.
  const canSeeActivity = permission.can(
    ProjectPermissionAgentVaultSessionActions.ReadAny,
    ProjectPermissionSub.AgentVaultSessions
  );
  const isActive = status === "active";
  const serviceMediaOf = (serviceName: string) => {
    const service = resolved.services.find(({ name }) => name === serviceName);
    return service ? serviceMedia(service) : undefined;
  };
  let editReason: string | undefined;
  if (!isActive)
    editReason = `This agent is ${AGENT_STATUS_LABEL[status].toLowerCase()}, so its access can't change.`;
  else if (!canEdit)
    editReason =
      "Only the connection's owner can change what it reaches. You can revoke it, or change what the owner is granted.";
  // Gone agents stay readable, so there is nothing left to change or revoke.
  const headerActions = isActive ? (
    <>
      <Button
        variant="outline"
        size="sm"
        icon="pencil"
        disabledReason={editReason}
        onClick={() => setEditing(true)}
      >
        Edit access
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" iconOnly icon="more" aria-label="Agent options" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem variant="destructive" onSelect={onRevoke}>
            <Icon name="trash" />
            {revokeLabel}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  ) : undefined;
  // Like a session's strip on main: everything about the agent in one band, so the log below gets the full width.
  const strip = (
    <Grid gap={16} role="group" aria-label="Agent details">
      {details.map((detail) => (
        <Detail key={detail.label}>
          <DetailLabel>{detail.label}</DetailLabel>
          <DetailValue>{detail.value}</DetailValue>
        </Detail>
      ))}
      <Detail>
        <DetailLabel>Services</DetailLabel>
        <DetailValue>
          <AccessList
            isAll={access.allServices}
            names={access.services}
            icon="proxy"
            noun="services"
            mediaOf={serviceMediaOf}
            linkOf={chipLinks.service}
          />
        </DetailValue>
      </Detail>
      <Detail>
        <DetailLabel>Skills</DetailLabel>
        <DetailValue>
          <AccessList
            isAll={access.allSkills}
            names={access.skills}
            icon="book"
            noun="skills"
            linkOf={chipLinks.skill}
          />
        </DetailValue>
      </Detail>
    </Grid>
  );
  return (
    <>
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent
          size={canSeeActivity ? "workspace" : "md"}
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <SheetHeader actions={headerActions}>
            <SheetTitle>
              <Inline gap={8} align="center" wrap={false}>
                {media}
                <span>{title}</span>
                {!isActive && (
                  <Badge tone={status === "revoked" ? "bad" : "soft"}>
                    {AGENT_STATUS_LABEL[status]}
                  </Badge>
                )}
              </Inline>
            </SheetTitle>
            <SheetDescription>
              <Meta>{connectionId}</Meta>
            </SheetDescription>
          </SheetHeader>
          <SheetBody>
            <Stack gap={24}>
              {strip}
              {canSeeActivity && (
                <AgentActivity runs={runs} activity={activity} isActive={isActive} />
              )}
            </Stack>
          </SheetBody>
        </SheetContent>
      </Sheet>
      {editing && (
        <EditAccessSheet
          projectId={projectId}
          token={access}
          description={editDescription}
          onSave={onSaveAccess}
          onOpenChange={setEditing}
        />
      )}
    </>
  );
};

const expiresValue = (token: TAccessToken) => {
  if (!token.expiresAt) return "Never";
  if (Date.parse(token.expiresAt) < Date.now()) return `Expired ${dateTimeText(token.expiresAt)}`;
  return `${dateTimeText(token.expiresAt)} (${expiryText(token).replace("Expires in", "in")})`;
};

export const AccessTokenSheet = ({
  projectId,
  token,
  onOpenChange,
  onRevoke,
  onShowIdentity
}: {
  projectId: string;
  token: TAccessToken;
  onOpenChange: (open: boolean) => void;
  onRevoke: () => void;
  onShowIdentity?: () => void;
}) => (
  <ConnectionSheet
    projectId={projectId}
    connectionId={token.id}
    canEdit={token.owner === PROTOTYPE_ME}
    status={tokenStatus(token)}
    title={token.name}
    media={<Media icon="key" size="sm" />}
    details={[
      {
        label: "Identity",
        value: (
          <IdentityValue
            name={token.owner}
            isMachine={token.ownerIsMachine}
            onBehalfOf={token.onBehalfOf}
            onShowConnections={onShowIdentity}
          />
        )
      },
      {
        label: "Connected through",
        value: (
          <Badge tone="ok" icon="key">
            Access token
          </Badge>
        )
      },
      { label: "Created", value: dateTimeText(token.createdAt) },
      { label: "Last used", value: token.lastUsedAt ? startedText(token.lastUsedAt) : "Never" },
      token.revokedAt
        ? { label: "Revoked", value: dateTimeText(token.revokedAt) }
        : { label: "Expires", value: expiresValue(token) }
    ]}
    access={token}
    runs={token.runs}
    activity={{
      kind: "proxy",
      services: token.allServices ? ["github-api", "sentry"] : token.services,
      model: token.model
    }}
    revokeLabel="Revoke token"
    editDescription={`${token.name} keeps its token. Only what it can reach changes.`}
    onSaveAccess={(access) => updateTokenAccess(token.id, access)}
    onRevoke={onRevoke}
    onOpenChange={onOpenChange}
  />
);

// Prototype: an MCP app's calls are one stream, shown as one row per day.
export const demoAppLastUsedAt = (appName: string) =>
  minutesAgo(DEMO_APPS[appName]?.lastUsedMinutesAgo ?? 60);

// An MCP app's calls are one stream, so its activity is a day per row, ending at its last use.
const appDays = (id: string, appName: string): TRun[] => {
  const lastUsed = DEMO_APPS[appName]?.lastUsedMinutesAgo ?? 60;
  return [
    [0, 40, 18],
    [1, 70, 44],
    [3, 35, 9]
  ].map(([daysLater, minutes, requests], index) => {
    const end = Date.now() - (lastUsed + daysLater * DAY_MINUTES) * 60_000;
    return {
      id: `${id}#day${index}`,
      path: [],
      startedAt: new Date(end - minutes * 60_000).toISOString(),
      endedAt: new Date(end).toISOString(),
      requests
    };
  });
};

export const AppConnectionSheet = ({
  projectId,
  id,
  name,
  app,
  media,
  member,
  connectedAt,
  onOpenChange,
  onDisconnect,
  onShowIdentity
}: {
  projectId: string;
  id: string;
  name: string;
  app: TAgentVaultMcpApp;
  media?: ReactNode;
  member: string;
  connectedAt: string;
  onOpenChange: (open: boolean) => void;
  onDisconnect: () => void;
  onShowIdentity?: () => void;
}) => {
  const access = appAccessOf(useAppAccess(), id, name);
  const days = appDays(id, name);
  return (
    <ConnectionSheet
      projectId={projectId}
      connectionId={id}
      canEdit={member === PROTOTYPE_ME}
      status="active"
      title={name}
      media={media}
      details={[
        {
          label: "Identity",
          value: <IdentityValue name={member} onShowConnections={onShowIdentity} />
        },
        {
          label: "Connected through",
          value: (
            <Badge tone="info" icon="globe">
              MCP gateway
            </Badge>
          )
        },
        { label: "Connected", value: dateTimeText(connectedAt) },
        { label: "Last used", value: startedText(demoAppLastUsedAt(name)) }
      ]}
      access={access}
      runs={days}
      activity={{ kind: "gateway", services: DEMO_APPS[name]?.services ?? [], app }}
      revokeLabel="Disconnect"
      editDescription={`${name} stays connected. Only what it can reach changes.`}
      onSaveAccess={(next) => {
        setAppAccess(id, next);
        if (widens(access, next))
          toast({
            tone: "ok",
            title: `Saved what ${name} can reach`,
            description: `Start a new chat in ${name} to see the new tools.`
          });
        else saved(`Saved what ${name} can reach`);
      }}
      onRevoke={onDisconnect}
      onOpenChange={onOpenChange}
    />
  );
};

export type TConnectKind = "mcp" | "token";

type TAgentLogo = { name: string; logo?: string };

const CONNECT_OPTIONS: {
  kind: TConnectKind;
  icon: "globe" | "key";
  title: string;
  description: string;
  logos: TAgentLogo[];
}[] = [
  {
    kind: "mcp",
    icon: "globe",
    title: "MCP gateway",
    description: "For MCP apps like Claude and ChatGPT.",
    logos: [
      { name: "Claude", logo: "Claude.svg" },
      { name: "ChatGPT", logo: "OpenAI.png" }
    ]
  },
  {
    kind: "token",
    icon: "key",
    title: "Access token",
    description: "For agents in a terminal, container or sandbox.",
    logos: [
      { name: "Terminal" },
      { name: "Docker", logo: "Docker.png" },
      { name: "Modal", logo: "Modal.svg" }
    ]
  }
];

const AgentLogos = ({ logos }: { logos: TAgentLogo[] }) => (
  <Inline gap={4} align="center" wrap={false} aria-hidden>
    {logos.map((agent) =>
      agent.logo ? (
        <ProviderIcon key={agent.name} icon={agent.logo} alt="" size="sm" title={agent.name} />
      ) : (
        <Icon key={agent.name} name="terminal" size={16} />
      )
    )}
  </Inline>
);

// The logos sit at the title line's end so both options' logos line up in one column.
const ConnectOptionTitle = ({ option }: { option: (typeof CONNECT_OPTIONS)[number] }) => (
  <Inline gap={16} align="center" justify="between" wrap={false} style={{ width: "100%" }}>
    {option.title}
    <AgentLogos logos={option.logos} />
  </Inline>
);

export const ConnectAgentMenu = ({
  onChoose,
  variant = "accent"
}: {
  onChoose: (kind: TConnectKind) => void;
  variant?: "accent" | "outline";
}) => (
  <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant={variant} iconRight="chev-down">
        Connect an agent
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      {CONNECT_OPTIONS.map((option) => (
        <DropdownMenuItem
          key={option.kind}
          description={option.description}
          onSelect={() => onChoose(option.kind)}
        >
          <Icon name={option.icon} />
          <ConnectOptionTitle option={option} />
        </DropdownMenuItem>
      ))}
    </DropdownMenuContent>
  </DropdownMenu>
);

export const ConnectAgentCards = ({ onChoose }: { onChoose: (kind: TConnectKind) => void }) => (
  <Stack gap={12}>
    {CONNECT_OPTIONS.map((option) => (
      <Tile
        key={option.kind}
        layout="row"
        media={<Media icon={option.icon} />}
        title={<ConnectOptionTitle option={option} />}
        description={option.description}
        onClick={() => onChoose(option.kind)}
      />
    ))}
  </Stack>
);

export const McpConnectDialog = ({
  orgId,
  projectId,
  open,
  onOpenChange
}: {
  orgId: string;
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) => {
  const mcpEndpoints = useAgentVaultMcpEndpoints(projectId);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Connect through the MCP gateway</DialogTitle>
          <DialogDescription>
            Your app shows up here once you sign in and approve it.
          </DialogDescription>
        </DialogHeader>
        <McpGatewayConnectBody
          orgId={orgId}
          projectId={projectId}
          endpoints={mcpEndpoints.endpoints}
          neverConnectedNames={mcpEndpoints.neverConnectedNames}
        />
      </DialogContent>
    </Dialog>
  );
};

export const ConnectAgentLinkButton = ({
  orgId,
  projectId,
  variant = "accent"
}: {
  orgId: string;
  projectId: string;
  variant?: "accent" | "outline";
}) => {
  const navigate = useNavigate();
  return (
    <ConnectAgentMenu
      variant={variant}
      onChoose={(kind) =>
        navigate({
          to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/agents"),
          params: { orgId, projectId },
          search: { connect: kind } as never
        })
      }
    />
  );
};
