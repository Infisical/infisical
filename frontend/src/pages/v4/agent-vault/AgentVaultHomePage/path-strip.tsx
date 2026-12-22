import { type ReactNode } from "react";
import { Card, CardContent } from "@infisical/cipher/ui/card";
import { Halftone } from "@infisical/cipher/ui/halftone";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { SmallText, Text } from "@infisical/cipher/ui/text";

import { ProjectType } from "@app/hooks/api/projects/types";

import { ProviderIcon } from "../../components/provider-icon";
import { productOf } from "../../shell/navigation";

import css from "./home.module.css";

const EXAMPLE_AGENTS = ["Claude.svg", "OpenAI.png", "VSCode.svg"];
const EXAMPLE_SERVICES = ["GitHub.png", "Linear.svg", "Notion.svg", "Sentry.svg"];

const Examples = ({ images }: { images: string[] }) => (
  <Inline gap={12} align="center" wrap={false} className={css.examples} aria-hidden>
    {images.map((image) => (
      <ProviderIcon key={image} icon={image} alt="" size="md" />
    ))}
  </Inline>
);

const Stop = ({
  title,
  media,
  status,
  hint
}: {
  title: string;
  media: ReactNode;
  status?: ReactNode;
  /** What this end does, until there is a status to show. */
  hint: string;
}) => (
  <li className={css.stop}>
    <span className={css.stopMedia}>{media}</span>
    <Stack gap={2}>
      <Text>{title}</Text>
      <SmallText muted={!status}>{status ?? hint}</SmallText>
    </Stack>
  </li>
);

const Arrow = () => (
  <li className={css.arrow} aria-hidden>
    <Icon name="arrow-right" />
  </li>
);

/**
 * How a request travels, which is also the project's state: each end shows examples until it has something of its
 * own to show.
 */
export const PathStrip = ({
  isProjectWide,
  agents,
  services,
  infrastructure
}: {
  /** Whether both ends count the whole project rather than only what is the caller's own. */
  isProjectWide: boolean;
  agents: { media: ReactNode; status: ReactNode } | null;
  services: { media: ReactNode; status: ReactNode } | null;
  /** The project's own proxies and MCP gateways, once it has any. */
  infrastructure?: ReactNode;
}) => (
  <Card>
    <CardContent className={css.strip}>
      <ol className={css.path} aria-label="How Agent Vault works">
        <Stop
          title={isProjectWide ? "Agents" : "Your agents"}
          media={agents?.media ?? <Examples images={EXAMPLE_AGENTS} />}
          status={agents?.status}
          hint="Ask for a service. They never hold a credential."
        />
        <Arrow />
        <li className={css.vault}>
          <Halftone tone="accent" seed="agent-vault-home" width={180} height={64} ambient />
          <span className={css.stopMedia}>
            <Icon name={productOf(ProjectType.AgentVault).icon} size={24} />
          </span>
          <Stack gap={2}>
            <Text>Agent Vault</Text>
            <SmallText muted>Checks access, adds the credential and logs the request.</SmallText>
            {infrastructure}
          </Stack>
        </li>
        <Arrow />
        <Stop
          title={isProjectWide ? "Services" : "Your services"}
          media={services?.media ?? <Examples images={EXAMPLE_SERVICES} />}
          status={services?.status}
          hint="Get a normal request, with the credential in place."
        />
      </ol>
    </CardContent>
  </Card>
);
