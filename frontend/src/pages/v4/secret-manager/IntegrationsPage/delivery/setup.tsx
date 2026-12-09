import { useState } from "react";
import { CodeBlock } from "@infisical/cipher/ui/code-block";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Tabs } from "@infisical/cipher/ui/tabs";

import { ProviderIcon } from "../../../components/provider-icon";
import { providerMedia, providerOf } from "../../../components/provider-label";
import { ANY_COMMAND, FRAMEWORKS, type Method, type Stack as StackEntry } from "./catalog";
import type { ProtoProject } from "./fixtures";

import css from "./delivery.module.css";

export const MethodMedia = ({ method, size = "sm" }: { method: Method; size?: "sm" | "md" }) =>
  method.image ? (
    <ProviderIcon icon={method.image} alt="" size={size} />
  ) : (
    <span className={css.glyph} data-size={size}>
      <Icon name={method.icon ?? "terminal"} />
    </span>
  );

export const stackMedia = (stack: StackEntry) =>
  stack.image ? <ProviderIcon icon={stack.image} alt="" size="sm" /> : undefined;

export type SetupSelection = {
  method: Method;
  variant?: string;
  stack?: StackEntry;
};

export const SetupPanel = ({
  project,
  selection,
  fields = "row",
  onCreateIdentity
}: {
  project: ProtoProject;
  selection: SetupSelection;
  fields?: "row" | "stacked";
  onCreateIdentity: () => void;
}) => {
  const { method } = selection;
  const [variant, setVariant] = useState(selection.variant ?? method.variants[0].value);
  const [environment, setEnvironment] = useState(project.environments[0].slug);
  const [path, setPath] = useState("/");
  const [identityId, setIdentityId] = useState("");
  const [stackName, setStackName] = useState(selection.stack?.name ?? "Next.js");

  const needsIdentity = method.auth === "identity" || variant === "server";
  const stack = FRAMEWORKS.find((entry) => entry.name === stackName) ?? ANY_COMMAND;
  const steps = method.steps({
    projectId: project.projectId,
    projectSlug: project.projectSlug,
    siteUrl: project.siteUrl,
    isCloud: project.isCloud,
    environment,
    path: path.trim() || "/",
    identityId: identityId || undefined,
    variant,
    stack
  });

  const controls = (
    <div className={css.fields}>
      {method.id === "cli" && (
        <Field label="Stack">
          <Combobox
            label="Stack"
            value={stackName}
            onChange={setStackName}
            searchPlaceholder="Search stacks"
            options={[...FRAMEWORKS, ANY_COMMAND].map((entry) => ({
              value: entry.name,
              label: entry.name,
              media: stackMedia(entry)
            }))}
          />
        </Field>
      )}
      <Field label="Environment">
        <Combobox
          label="Environment"
          searchPlaceholder="Search environments"
          value={environment}
          onChange={setEnvironment}
          options={project.environments.map((env) => ({
            value: env.slug,
            label: env.name
          }))}
        />
      </Field>
      <Field label="Secret path">
        <Input mono value={path} onChange={(event) => setPath(event.target.value)} />
      </Field>
      {needsIdentity && (
        <Field label="Machine identity">
          <Combobox
            label="Machine identity"
            placeholder="Select identity"
            value={identityId}
            onChange={setIdentityId}
            emptyText="No identities have access to this project"
            options={project.identities.map((entry) => ({
              value: entry.id,
              label: entry.name,
              media: providerMedia("identity-auth", entry.authMethod),
              description: providerOf("identity-auth", entry.authMethod)?.name
            }))}
            creation={{
              mode: "action",
              label: "Create machine identity",
              onSelect: onCreateIdentity
            }}
          />
        </Field>
      )}
    </div>
  );

  const output = (
    <Stack gap={16} className={css.steps}>
      {method.variants.length > 1 && (
        <Tabs
          label={`${method.name} setup`}
          variant="segmented"
          value={variant}
          onValueChange={setVariant}
          tabs={method.variants.map((entry) => ({ ...entry, content: null }))}
        />
      )}
      {steps.map((step) => (
        <CodeBlock
          key={step.label}
          label={step.label}
          code={step.code}
          language={step.language ?? "bash"}
          wrap
        />
      ))}
    </Stack>
  );

  return fields === "stacked" ? (
    <div className={css.split} data-fields="stacked">
      {controls}
      {output}
    </div>
  ) : (
    <Stack gap={24}>
      {controls}
      {output}
    </Stack>
  );
};

export const SetupSheet = ({
  project,
  selection,
  onClose,
  onCreateIdentity
}: {
  project: ProtoProject;
  selection?: SetupSelection;
  onClose: () => void;
  onCreateIdentity: () => void;
}) => (
  <Sheet open={Boolean(selection)} onOpenChange={(open) => !open && onClose()}>
    {selection && (
      <SheetContent size="lg">
        <SheetHeader>
          <Inline gap={8} align="center" wrap={false}>
            <MethodMedia method={selection.method} />
            <SheetTitle
              badges={
                <DocumentationLink href={selection.method.docs} subject={selection.method.name} />
              }
            >
              {selection.method.name}
            </SheetTitle>
          </Inline>
        </SheetHeader>
        <SheetBody>
          <SetupPanel
            key={selection.method.id}
            project={project}
            selection={selection}
            onCreateIdentity={onCreateIdentity}
          />
        </SheetBody>
      </SheetContent>
    )}
  </Sheet>
);
