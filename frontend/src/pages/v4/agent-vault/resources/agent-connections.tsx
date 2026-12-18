import { type ReactNode, useState, useSyncExternalStore } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable } from "@infisical/cipher/ui/data-table";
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
import { Detail, DetailLabel, DetailValue } from "@infisical/cipher/ui/detail";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Media, Tile } from "@infisical/cipher/ui/item";
import { Grid, Inline, Stack } from "@infisical/cipher/ui/layout";
import { Select } from "@infisical/cipher/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@infisical/cipher/ui/toggle-group";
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
import { Heading, Meta, Text } from "@infisical/cipher/ui/text";
import { useNavigate, useParams } from "@tanstack/react-router";

import type { TAgentVaultProjectService, TAgentVaultSkill } from "@app/hooks/api/agentVault/types";

import { saved, toast } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { ProviderIcon } from "../../components/provider-icon";
import { v4Path } from "../../links";
import { ServicesField, SkillsField } from "../AgentVaultSessionsPage/create-session-sheet";
import { AgentSetup } from "./agent-setup";
import { McpGatewayConnectBody, useAgentVaultMcpEndpoints } from "./connect-app-button";
import { serviceMedia } from "./shared";

// Prototype only: access tokens live in memory until the backend has them.
export const PROTOTYPE_ME = "Sarah Lin";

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
  // Each run of the agent, named when it was started with --session.
  sessions: {
    id: string;
    name: string | null;
    startedAt: string;
    duration: string;
    requests: number;
  }[];
};

const daysFromNow = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

// Prototype: each run's session ID is one of the demo project's sessions, so "open log" lands on a real one.
const run = (
  index: number,
  name: string | null,
  startedMinutesAgo: number,
  duration: string,
  requests: number
) => ({
  id: `d1000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  name,
  startedAt: minutesAgo(startedMinutesAgo),
  duration,
  requests
});

const DAY_MINUTES = 60 * 24;

let tokens: TAccessToken[] = [
  {
    id: "7c1e4a52-9b3d-4f6a-8e21-5d0c3a7b9f14",
    name: "laptop-claude-code",
    owner: PROTOTYPE_ME,
    allServices: false,
    allSkills: true,
    services: ["github-api", "sentry", "datadog-us5", "orders-db"],
    skills: [],
    createdAt: minutesAgo(DAY_MINUTES * 7),
    expiresAt: daysFromNow(83),
    lastUsedAt: minutesAgo(2),
    sessions: [
      run(1, null, 2, "Running", 214),
      run(3, "incident 4512", 180, "48 min", 1032),
      run(2, null, 320, "12 min", 96),
      run(5, "Release notes v2.14", 60 * 22, "1 h 20 min", 2410),
      run(9, "flaky test hunt", DAY_MINUTES * 2, "2 h 5 min", 3870),
      run(10, null, DAY_MINUTES * 4, "7 min", 41)
    ]
  },
  {
    id: "2f8b6d10-47ac-4e93-b5c8-91e3d7a4c602",
    name: "cursor-cloud-agents",
    owner: PROTOTYPE_ME,
    allServices: false,
    allSkills: false,
    services: ["github-api", "linear-mcp"],
    skills: [],
    createdAt: minutesAgo(DAY_MINUTES * 28),
    expiresAt: daysFromNow(27),
    lastUsedAt: minutesAgo(60),
    sessions: [run(4, null, 60, "9 min", 388), run(6, null, 400, "31 min", 2941)]
  },
  {
    id: "9d2c7e41-3a6b-4f80-b1d5-6e9a2c4f8b37",
    name: "sarah-codex-review",
    owner: PROTOTYPE_ME,
    allServices: false,
    allSkills: false,
    services: ["github-api"],
    skills: [],
    createdAt: minutesAgo(DAY_MINUTES * 2),
    expiresAt: daysFromNow(2),
    lastUsedAt: null,
    sessions: []
  },
  {
    id: "b94a3e7f-1c58-4d2b-a6f0-3e8c5b1d7a49",
    name: "marcus-codex",
    owner: "Marcus Webb",
    allServices: false,
    allSkills: false,
    services: ["github-api"],
    skills: [],
    createdAt: minutesAgo(DAY_MINUTES * 3),
    expiresAt: daysFromNow(27),
    lastUsedAt: minutesAgo(90),
    sessions: [run(7, null, 90, "14 min", 122), run(11, "migrate billing tests", 60 * 26, "52 min", 940)]
  },
  {
    id: "5e8f1a93-7c24-4d6b-9f03-a2b6c8e4d710",
    name: "marcus-laptop",
    owner: "Marcus Webb",
    allServices: true,
    allSkills: true,
    services: [],
    skills: [],
    createdAt: minutesAgo(DAY_MINUTES * 45),
    expiresAt: daysFromNow(45),
    lastUsedAt: minutesAgo(DAY_MINUTES * 38),
    sessions: [run(12, null, DAY_MINUTES * 38, "22 min", 310)]
  },
  {
    id: "c3a9d5e2-8f17-4b40-a6c3-1d7e9f2b5a86",
    name: "priya-claude-code",
    owner: "Priya Raman",
    allServices: false,
    allSkills: true,
    services: ["zendesk", "orders-db", "stripe-test", "internal-billing"],
    skills: [],
    createdAt: minutesAgo(DAY_MINUTES * 12),
    expiresAt: daysFromNow(78),
    lastUsedAt: minutesAgo(25),
    sessions: [
      run(13, "refund backlog", 25, "Running", 506),
      run(14, null, 60 * 5, "17 min", 233),
      run(15, "chargeback SUP-2291", DAY_MINUTES + 120, "36 min", 812)
    ]
  },
  {
    id: "f41b7c08-2d93-4e5a-8b6f-7a0c3e9d1b52",
    name: "priya-e2b-sandbox",
    owner: "Priya Raman",
    allServices: false,
    allSkills: false,
    services: ["notion-mcp", "google-drive"],
    skills: [],
    createdAt: minutesAgo(DAY_MINUTES * 60),
    expiresAt: null,
    lastUsedAt: minutesAgo(DAY_MINUTES * 9),
    sessions: [run(16, null, DAY_MINUTES * 9, "1 h 2 min", 1477)]
  },
  {
    id: "0a6d3f95-b182-4c7e-9e54-d8f1a2c6b309",
    name: "diego-oncall-agent",
    owner: "Diego Alvarez",
    allServices: false,
    allSkills: false,
    services: ["datadog-us5", "sentry", "jira-cloud"],
    skills: ["incident-triage"],
    createdAt: minutesAgo(DAY_MINUTES),
    expiresAt: daysFromNow(6),
    lastUsedAt: minutesAgo(8),
    sessions: [run(17, "Incident 4821 investigation", 8, "Running", 642), run(18, null, 60 * 9, "26 min", 418)]
  },
  {
    id: "6b2e9a47-d530-4f18-a7c9-3e1d8b5f0c24",
    name: "diego-opencode",
    owner: "Diego Alvarez",
    allServices: false,
    allSkills: false,
    services: ["build-server"],
    skills: [],
    createdAt: minutesAgo(DAY_MINUTES * 4),
    expiresAt: daysFromNow(26),
    lastUsedAt: null,
    sessions: []
  },
  {
    id: "e05d9c3a-6b27-48f1-9a4e-c7f2b8d61035",
    name: "ticket-88213",
    owner: "support-triage-bot",
    ownerIsMachine: true,
    onBehalfOf: "Priya Raman",
    allServices: false,
    allSkills: false,
    services: ["zendesk", "orders-db"],
    skills: [],
    createdAt: minutesAgo(5),
    expiresAt: minutesFromNow(55),
    lastUsedAt: minutesAgo(1),
    sessions: [run(8, "Ticket 88213", 5, "Running", 61)]
  },
  {
    id: "8c4f2b6e-91a7-4d35-b0e8-5f3a7c9d2e16",
    name: "ticket-88219",
    owner: "support-triage-bot",
    ownerIsMachine: true,
    onBehalfOf: "Marcus Webb",
    allServices: false,
    allSkills: false,
    services: ["zendesk"],
    skills: [],
    createdAt: minutesAgo(14),
    expiresAt: minutesFromNow(46),
    lastUsedAt: minutesAgo(4),
    sessions: [run(19, "Ticket 88219", 14, "Running", 37)]
  },
  {
    id: "4a7f2c8e-d315-4b96-8c0a-f6e1b3d9a572",
    name: "run-8f2a",
    owner: "nightly-eval-runner",
    ownerIsMachine: true,
    allServices: false,
    allSkills: false,
    services: ["github-api", "sentry"],
    skills: [],
    createdAt: minutesAgo(12),
    expiresAt: minutesFromNow(48),
    lastUsedAt: minutesAgo(3),
    sessions: [run(20, null, 12, "Running", 143)]
  },
  {
    id: "1d9e5c73-a4b8-4f26-9c1e-b7d3f0a8e641",
    name: "run-8f2b",
    owner: "nightly-eval-runner",
    ownerIsMachine: true,
    allServices: false,
    allSkills: false,
    services: ["github-api"],
    skills: [],
    createdAt: minutesAgo(9),
    expiresAt: minutesFromNow(51),
    lastUsedAt: minutesAgo(2),
    sessions: [run(21, null, 9, "Running", 88)]
  },
  {
    id: "a8b3e6d1-5f27-4c94-8d0b-2e7c1f9a4b63",
    name: "release-v2.15",
    owner: "ci-release-agent",
    ownerIsMachine: true,
    allServices: false,
    allSkills: false,
    services: ["github-api", "build-server"],
    skills: ["release-notes"],
    createdAt: minutesAgo(30),
    expiresAt: minutesFromNow(30),
    lastUsedAt: minutesAgo(6),
    sessions: [run(22, "release-notes-drafter", 30, "Running", 455)]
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

export const useSessionConnection = (
  sessionId: string,
  owner: string,
  fallback: { name: string; services: string[] }
): TSessionConnection => {
  const tokens = useAccessTokens();
  // The demo's sessions and the prototype's tokens share IDs loosely, so the owner has to match too.
  const exact = tokens.find(
    (entry) => entry.owner === owner && entry.sessions.some((session) => session.id === sessionId)
  );
  // Prototype: any other session of someone who holds tokens is pinned to one of theirs, picked from its ID.
  const owned = tokens.filter((entry) => entry.owner === owner);
  const seed = [...sessionId].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  const token = exact ?? (owned.length ? owned[seed % owned.length] : undefined);
  if (!token) return fallback;
  return { name: token.name, services: token.services, tokenId: token.id };
};
const addToken = (token: TAccessToken) => {
  tokens = [token, ...tokens];
  emit();
};
export const revokeAccessToken = (id: string) => {
  tokens = tokens.filter((token) => token.id !== id);
  emit();
};
export type TAccess = Pick<TAccessToken, "allServices" | "allSkills" | "services" | "skills">;

const updateTokenAccess = (id: string, access: TAccess) => {
  tokens = tokens.map((token) => (token.id === id ? { ...token, ...access } : token));
  emit();
};

// Prototype: what each app connected through an MCP gateway may use. An app starts with everything its member has.
const ALL_ACCESS: TAccess = { allServices: true, allSkills: true, services: [], skills: [] };
let appAccess: Record<string, TAccess> = {};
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
      sessions: []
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
      <SheetContent size={created ? "lg" : "md"}>
        <SheetHeader>
          <SheetTitle>{created ? `${created.name} is ready` : "New access token"}</SheetTitle>
          <SheetDescription>
            {created
              ? "Copy the token now. You won't see it again."
              : "An agent using this token reaches only what you allow here. Every run of the agent is its own session."}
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
                <Field label="Name" error={nameError} description="Name it after the agent or machine." wide>
                  <Input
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
  mediaOf
}: {
  isAll: boolean;
  names: string[];
  icon: "proxy" | "book";
  noun: string;
  mediaOf?: (name: string) => ReactNode;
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
          {...(mediaOf?.(name) ? { media: mediaOf(name) } : { icon })}
        >
          {name}
        </Badge>
      ))}
    </Inline>
  );
};

// The same service chips the connection sheet shows, for a session's copy of its access.
export const ServiceChips = ({ projectId, names }: { projectId: string; names: string[] }) => {
  const resolved = useResolvedAccess(projectId, { allServices: false, allSkills: false, services: names, skills: [] });
  return (
    <AccessList
      isAll={false}
      names={names}
      icon="proxy"
      noun="services"
      mediaOf={(name) => {
        const service = resolved.services.find((entry) => entry.name === name);
        return service ? serviceMedia(service) : undefined;
      }}
    />
  );
};

type TSessionRow = TAccessToken["sessions"][number];

type TConnectionDetail = { label: string; value: ReactNode };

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
      {onShowConnections ? (
        <Button
          variant="link"
          underline="hover"
          title={`Show all of ${name}'s connections`}
          onClick={onShowConnections}
        >
          {name}
        </Button>
      ) : (
        <span>{name}</span>
      )}
      {onBehalfOf && <Text muted>On behalf of {onBehalfOf}</Text>}
    </Stack>
  </Inline>
);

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
  title,
  details,
  access,
  sessions,
  emptySessions,
  revokeLabel,
  editDescription,
  onSaveAccess,
  onRevoke,
  onOpenChange,
  onOpenSession,
  onViewAllSessions
}: {
  projectId: string;
  connectionId: string;
  // Only the connection's owner changes what it can reach. An admin can see and revoke someone else's.
  canEdit: boolean;
  title: string;
  // Everything the connection's row in the list shows, and more.
  details: TConnectionDetail[];
  access: TAccess;
  sessions: TSessionRow[];
  emptySessions: ReactNode;
  revokeLabel: string;
  editDescription: string;
  onSaveAccess: (access: TAccess) => void;
  onRevoke: () => void;
  onOpenChange: (open: boolean) => void;
  onOpenSession?: (sessionId: string) => void;
  onViewAllSessions: () => void;
}) => {
  const [editing, setEditing] = useState(false);
  const resolved = useResolvedAccess(projectId, access);
  const serviceMediaOf = (serviceName: string) => {
    const service = resolved.services.find(({ name }) => name === serviceName);
    return service ? serviceMedia(service) : undefined;
  };
  return (
    <>
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent size="lg">
          <SheetHeader>
            <SheetTitle>{title}</SheetTitle>
            <SheetDescription>
              <Meta>{connectionId}</Meta>
            </SheetDescription>
          </SheetHeader>
          <SheetBody>
            <Stack gap={24}>
              <Grid gap={16} role="group" aria-label="Connection details">
                {details.map((detail) => (
                  <Detail key={detail.label}>
                    <DetailLabel>{detail.label}</DetailLabel>
                    <DetailValue>{detail.value}</DetailValue>
                  </Detail>
                ))}
              </Grid>
              <Stack gap={12}>
                <Inline gap={8} align="center" justify="between">
                  <Heading level={3} size="subsection">
                    Access
                  </Heading>
                  <Button
                    variant="outline"
                    size="sm"
                    icon="pencil"
                    disabledReason={
                      canEdit
                        ? undefined
                        : "Only the connection's owner can change what it reaches. You can revoke it, or change what the owner is granted."
                    }
                    onClick={() => setEditing(true)}
                  >
                    Edit access
                  </Button>
                </Inline>
                <Stack gap={6}>
                  <Text muted>Services</Text>
                  <AccessList
                    isAll={access.allServices}
                    names={access.services}
                    icon="proxy"
                    noun="services"
                    mediaOf={serviceMediaOf}
                  />
                </Stack>
                <Stack gap={6}>
                  <Text muted>Skills</Text>
                  <AccessList isAll={access.allSkills} names={access.skills} icon="book" noun="skills" />
                </Stack>
              </Stack>
              <Stack gap={8}>
                <Inline gap={8} align="center" justify="between">
                  <Heading level={3} size="subsection">
                    Sessions
                  </Heading>
                  {sessions.length > 0 && (
                    <Button variant="outline" size="sm" iconRight="external" onClick={onViewAllSessions}>
                      View all sessions
                    </Button>
                  )}
                </Inline>
                {sessions.length ? (
                  <DataTable
                    label="Sessions"
                    rows={sessions}
                    getRowId={(row) => row.id}
                    rowLabel={(row) => row.name ?? `Session started ${startedText(row.startedAt)}`}
                    onRowActivate={(row) => onOpenSession?.(row.id)}
                    isRowActivatable={() => Boolean(onOpenSession)}
                    rowActions={
                      onOpenSession
                        ? {
                            menuLabel: "Session options",
                            inline: [
                              {
                                label: "Open session log in a new tab",
                                icon: "external",
                                onSelect: (row) => onOpenSession(row.id)
                              }
                            ]
                          }
                        : undefined
                    }
                    columns={[
                      {
                        id: "session",
                        header: "Session",
                        primary: true,
                        grow: true,
                        minWidth: 220,
                        text: (row) => row.name ?? "Unnamed",
                        render: (row) => row.name ?? <Text muted>Unnamed</Text>
                      },
                      { id: "started", header: "Started", width: 150, render: (row) => startedText(row.startedAt) },
                      { id: "duration", header: "Duration", width: 110, render: (row) => row.duration },
                      {
                        id: "requests",
                        header: "Requests",
                        width: 100,
                        align: "end",
                        render: (row) => row.requests.toLocaleString("en-US")
                      }
                    ]}
                  />
                ) : (
                  emptySessions
                )}
              </Stack>
            </Stack>
          </SheetBody>
          <SheetFooter>
            <Inline gap={8} justify="start" style={{ width: "100%" }}>
              <Button variant="destructive" onClick={onRevoke}>
                {revokeLabel}
              </Button>
            </Inline>
          </SheetFooter>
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

// A session row opens its log on the Sessions page in a new tab, so the connection stays open here.
const useOpenSessionLog = (projectId: string) => {
  const { orgId } = useParams({ strict: false }) as { orgId?: string };
  return (sessionId: string) => {
    const search = new URLSearchParams({ sessionId: sessionId.split("#")[0] });
    window.open(
      `/v4/organizations/${orgId ?? ""}/projects/agent-vault/${projectId}/sessions?${search}`,
      "_blank",
      "noopener"
    );
  };
};

// Names aren't unique, so a connection is always referred to by its ID.
const useViewAllSessions = (projectId: string, connection: string) => {
  const { orgId } = useParams({ strict: false }) as { orgId?: string };
  return () => {
    const search = new URLSearchParams({ connection });
    window.open(
      `/v4/organizations/${orgId ?? ""}/projects/agent-vault/${projectId}/sessions?${search}`,
      "_blank",
      "noopener"
    );
  };
};

// Prototype: which sessions a connection started, for the Sessions page's connection filter.
export const useConnectionSessions = (connectionId?: string) => {
  const token = useAccessTokens().find((entry) => entry.id === connectionId);
  return token
    ? {
        name: token.name,
        owner: token.owner,
        ids: new Set(token.sessions.map((session) => session.id))
      }
    : undefined;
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
    title={token.name}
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
      {
        label: "Expires",
        value: token.expiresAt
          ? `${dateTimeText(token.expiresAt)} (${expiryText(token).replace("Expires in", "in")})`
          : "Never"
      }
    ]}
    onViewAllSessions={useViewAllSessions(projectId, token.id)}
    access={token}
    sessions={token.sessions}
    emptySessions={
      <Stack gap={8}>
        <Text muted>No sessions yet. Each run of the agent shows up here.</Text>
        <Snippet prompt="$" label="Run agent" value="infisical agent-vault run -- claude" />
      </Stack>
    }
    revokeLabel="Revoke token"
    editDescription={`${token.name} keeps its token. Only what it can reach changes.`}
    onSaveAccess={(access) => updateTokenAccess(token.id, access)}
    onRevoke={onRevoke}
    onOpenChange={onOpenChange}
    onOpenSession={useOpenSessionLog(projectId)}
  />
);

export const AppConnectionSheet = ({
  projectId,
  id,
  name,
  member,
  connectedAt,
  onOpenChange,
  onDisconnect,
  onShowIdentity
}: {
  projectId: string;
  id: string;
  name: string;
  member: string;
  connectedAt: string;
  onOpenChange: (open: boolean) => void;
  onDisconnect: () => void;
  onShowIdentity?: () => void;
}) => {
  const access = appAccessOf(useAppAccess(), id, name);
  const openSessionLog = useOpenSessionLog(projectId);
  const viewAllSessions = useViewAllSessions(projectId, id);
  // Prototype: each conversation the app opens through the gateway is a session.
  const sessions: TSessionRow[] = [
    { id, name: "Pricing page copy review", startedAt: new Date(Date.now() - 4 * 60_000).toISOString(), duration: "Running", requests: 18 },
    { id: `${id}#2`, name: "Q4 roadmap notes", startedAt: connectedAt, duration: "6 min", requests: 44 }
  ];
  return (
    <ConnectionSheet
      projectId={projectId}
      connectionId={id}
      canEdit={member === PROTOTYPE_ME}
      title={name}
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
        { label: "Last used", value: startedText(sessions[0].startedAt) },
        { label: "Expires", value: "When it's disconnected" }
      ]}
      onViewAllSessions={viewAllSessions}
      access={access}
      sessions={sessions}
      emptySessions={<Text muted>No sessions yet.</Text>}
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
      onOpenSession={openSessionLog}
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
          <DialogDescription>Your app shows up here once you sign in and approve it.</DialogDescription>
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
          to: v4Path("/organizations/$orgId/projects/agent-vault/$projectId/agent-connections"),
          params: { orgId, projectId },
          search: { connect: kind } as never
        })
      }
    />
  );
};
