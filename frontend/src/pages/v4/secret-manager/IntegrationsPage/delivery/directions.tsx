import { useState } from "react";
import { TilePicker } from "@infisical/cipher/patterns/tile-picker";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { List, ListRow } from "@infisical/cipher/ui/list";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { Select } from "@infisical/cipher/ui/select";
import { Heading } from "@infisical/cipher/ui/text";

import { ProviderIcon } from "../../../components/provider-icon";
import { providerMedia, providerOf } from "../../../components/provider-label";
import {
  GUIDES,
  matchesMethod,
  matchingStacks,
  type Method,
  methodById,
  type MethodId,
  METHODS,
  type Stack as StackEntry
} from "./catalog";
import type { ProtoProject } from "./fixtures";
import { MethodMedia, SetupPanel, type SetupSelection, SetupSheet, stackMedia } from "./setup";

import css from "./delivery.module.css";

export type DirectionProps = {
  project: ProtoProject;
  accessHref: string;
  onCreateIdentity: () => void;
};

const CHIP_LIMIT = 6;

const StackChips = ({ method, query }: { method: Method; query: string }) => {
  const matched = matchingStacks(method, query);
  const rest = method.stacks.filter((stack) => !matched.includes(stack));
  const shown = [...matched, ...rest].slice(0, Math.max(CHIP_LIMIT, matched.length));
  const hidden = method.stacks.length - shown.length;
  return (
    <div className={css.chips}>
      {shown.map((stack) => (
        <Badge
          key={stack.name}
          tone={matched.includes(stack) ? "accent" : "outline"}
          media={stackMedia(stack)}
        >
          {stack.name}
        </Badge>
      ))}
      {hidden > 0 && <Badge tone="soft">{`${hidden} more`}</Badge>}
    </div>
  );
};

const GuideRows = ({ guides }: { guides: StackEntry[] }) =>
  guides.length > 0 && (
    <List label="Guides" title="Guides" variant="framed">
      {guides.map((guide) => (
        <ListRow
          key={guide.name}
          value={guide.name}
          label={guide.name}
          title={guide.name}
          media={stackMedia(guide)}
          href={guide.docs}
          external
        />
      ))}
    </List>
  );

/** A: the Frameworks tab becomes one guided flow; infrastructure tiles open setup in place. */
export const RunYourApp = ({ project, onCreateIdentity }: DirectionProps) => {
  const cli = methodById("cli");
  return (
    <SetupPanel
      project={project}
      selection={{ method: cli }}
      fields="stacked"
      onCreateIdentity={onCreateIdentity}
    />
  );
};

const tileKey = (method: Method, stack: StackEntry) => `${method.id}:${stack.name}`;

const VARIANT_BY_STACK: Record<string, string> = {
  "Kubernetes CSI": "csi",
  "Kubernetes Agent Injector": "injector",
  "GitLab CI": "gitlab",
  Jenkins: "other",
  "Bitbucket Pipelines": "other",
  "AWS Amplify": "other",
  Ansible: "ansible",
  "Docker Compose": "compose"
};

export const InfrastructureTiles = ({ project, onCreateIdentity }: DirectionProps) => {
  const [selection, setSelection] = useState<SetupSelection>();
  const methods = METHODS.filter((method) => method.id !== "cli" && method.id !== "sdk");
  const tiles = methods.flatMap((method) =>
    [
      ...(method.id === "agent" ? [{ name: method.name, image: method.image }] : []),
      ...method.stacks.filter((stack) => stack.image)
    ].map((stack) => ({ method, stack, value: tileKey(method, stack) }))
  );
  return (
    <>
      <TilePicker
        mediaStyle="logo"
        searchLabel="Search infrastructure"
        searchPlaceholder="Search infrastructure, such as Kubernetes, Terraform or Jenkins"
        noun="integrations"
        items={[
          ...tiles.map(({ method, stack, value }) => ({
            value,
            title: stack.name,
            eyebrow: method.name === stack.name ? undefined : method.name,
            media: stack.image ? (
              <ProviderIcon icon={stack.image} alt="" size="fill" />
            ) : (
              <MethodMedia method={method} size="md" />
            )
          })),
          ...GUIDES.map((guide) => ({
            value: guide.name,
            title: guide.name,
            eyebrow: "Guide",
            media: guide.image && <ProviderIcon icon={guide.image} alt="" size="fill" />,
            href: guide.docs,
            external: true
          }))
        ]}
        onSelect={(value) => {
          const tile = tiles.find((entry) => entry.value === value);
          if (tile)
            setSelection({
              method: tile.method,
              variant: VARIANT_BY_STACK[tile.stack.name]
            });
        }}
      />
      <SetupSheet
        project={project}
        selection={selection}
        onClose={() => setSelection(undefined)}
        onCreateIdentity={onCreateIdentity}
      />
    </>
  );
};

/** B: seven delivery methods instead of forty logos. */
export const DeliveryMethods = ({ project, onCreateIdentity }: DirectionProps) => {
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<SetupSelection>();
  const methods = METHODS.filter((method) => matchesMethod(method, query));
  const needle = query.trim().toLowerCase();
  const guides = GUIDES.filter((guide) => guide.name.toLowerCase().includes(needle));
  return (
    <Stack gap={24}>
      <div className={css.search}>
        <Input
          icon="search"
          type="search"
          aria-label="Search methods and stacks"
          placeholder="Search methods and stacks, such as Next.js, Terraform or Jenkins"
          placeholderShort="Search methods and stacks"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {methods.length === 0 && guides.length === 0 ? (
        <NoResultsState onClear={() => setQuery("")} />
      ) : (
        <>
          {methods.length > 0 && (
            <List label="Delivery methods" variant="framed">
              {methods.map((method) => (
                <ListRow
                  key={method.id}
                  value={method.id}
                  label={method.name}
                  title={method.name}
                  description={method.purpose}
                  media={<MethodMedia method={method} />}
                  actions={
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const [stack] = matchingStacks(method, query);
                        setSelection({
                          method,
                          stack,
                          variant: stack && VARIANT_BY_STACK[stack.name]
                        });
                      }}
                    >
                      Set Up
                    </Button>
                  }
                >
                  <StackChips method={method} query={query} />
                </ListRow>
              ))}
            </List>
          )}
          <GuideRows guides={guides} />
        </>
      )}
      <SetupSheet
        project={project}
        selection={selection}
        onClose={() => setSelection(undefined)}
        onCreateIdentity={onCreateIdentity}
      />
    </Stack>
  );
};

const IDENTITY_LIMIT = 5;

/** C: what already reads this project's secrets, ahead of what else could. */
export const InUseFirst = ({ project, accessHref, onCreateIdentity }: DirectionProps) => {
  const [selection, setSelection] = useState<SetupSelection>();
  const inUse = new Set<MethodId>(project.clients.map((client) => client.method));
  const identities = project.identities.slice(0, IDENTITY_LIMIT);
  const quiet = project.identities.length === 0 && project.clients.length === 0;
  return (
    <Stack gap={32}>
      {quiet ? (
        <EmptyState
          icon="machine"
          title="Nothing reads this project's secrets yet"
          size="sm"
          ghost={false}
        />
      ) : (
        <div className={css.pair}>
          <List
            label="Machine identities with access"
            title="Machine identities with access"
            count={project.identities.length}
            variant="framed"
            size="sm"
            footer={
              project.identities.length > IDENTITY_LIMIT && (
                <Button variant="link" size="sm" asChild>
                  <a href={accessHref}>{`View all ${project.identities.length}`}</a>
                </Button>
              )
            }
          >
            {identities.map((entry) => (
              <ListRow
                key={entry.id}
                value={entry.id}
                label={entry.name}
                title={entry.name}
                media={<Icon name="machine" />}
                description={
                  <span className={css.provider}>
                    {providerMedia("identity-auth", entry.authMethod)}
                    {providerOf("identity-auth", entry.authMethod)?.name}
                  </span>
                }
                meta={entry.lastLogin ?? "Never used"}
              />
            ))}
          </List>
          <List
            label="Clients seen in the last 30 days"
            title="Clients seen in the last 30 days"
            variant="framed"
            size="sm"
          >
            {project.clients.map((client) => (
              <ListRow
                key={client.label}
                value={client.label}
                label={client.label}
                title={client.label}
                media={<MethodMedia method={methodById(client.method)} />}
                meta={client.lastSeen}
              />
            ))}
            {project.serviceTokens > 0 && (
              <ListRow
                value="service-tokens"
                label="Service tokens"
                title="Service tokens"
                media={<Icon name="key" />}
                badge={<Badge tone="warn">Legacy</Badge>}
                meta={`${project.serviceTokens} active`}
              />
            )}
          </List>
        </div>
      )}
      <Stack gap={16}>
        <Heading level={2} size="section">
          Add a delivery method
        </Heading>
        <TilePicker
          searchable={false}
          noun="methods"
          items={METHODS.map((method) => ({
            value: method.id,
            title: method.name,
            description: method.purpose,
            media: <MethodMedia method={method} size="md" />,
            badge: inUse.has(method.id) ? <Badge tone="ok">In use</Badge> : undefined
          }))}
          onSelect={(value) => setSelection({ method: methodById(value as MethodId) })}
        />
      </Stack>
      <SetupSheet
        project={project}
        selection={selection}
        onClose={() => setSelection(undefined)}
        onCreateIdentity={onCreateIdentity}
      />
    </Stack>
  );
};

const TARGETS: {
  value: string;
  label: string;
  method: MethodId;
  variant?: string;
}[] = [
  {
    value: "local",
    label: "Local development",
    method: "cli",
    variant: "local"
  },
  { value: "cicd", label: "CI/CD pipeline", method: "cicd" },
  { value: "kubernetes", label: "Kubernetes", method: "kubernetes" },
  { value: "container", label: "Docker container", method: "docker" },
  { value: "server", label: "VM or server", method: "agent" },
  { value: "iac", label: "Terraform or Ansible", method: "iac" },
  { value: "code", label: "Application code", method: "sdk" }
];

/** D: one question-led surface in place of both tabs. */
export const ConnectYourApp = ({ project, onCreateIdentity }: DirectionProps) => {
  const [target, setTarget] = useState(TARGETS[0].value);
  const current = TARGETS.find((entry) => entry.value === target) ?? TARGETS[0];
  const method = methodById(current.method);
  return (
    <div className={css.split}>
      <div>
        <div className={css.wideOnly}>
          <List label="Where your app runs" title="Where does your app run?" variant="framed">
            {TARGETS.map((entry) => (
              <ListRow
                key={entry.value}
                value={entry.value}
                label={entry.label}
                title={entry.label}
                media={<MethodMedia method={methodById(entry.method)} />}
                current={entry.value === target}
                onClick={() => setTarget(entry.value)}
              />
            ))}
          </List>
        </div>
        <div className={css.narrowOnly}>
          <Field label="Where does your app run?">
            <Select
              label="Where does your app run?"
              value={target}
              onChange={setTarget}
              options={TARGETS.map((entry) => ({
                value: entry.value,
                label: entry.label
              }))}
            />
          </Field>
        </div>
      </div>
      <Stack gap={16} className={css.steps}>
        <Inline gap={8} align="center">
          <MethodMedia method={method} />
          <Heading level={2} size="section">
            {method.name}
          </Heading>
          <DocumentationLink href={method.docs} subject={method.name} />
        </Inline>
        <SetupPanel
          key={current.value}
          project={project}
          selection={{ method, variant: current.variant }}
          onCreateIdentity={onCreateIdentity}
        />
      </Stack>
    </div>
  );
};
