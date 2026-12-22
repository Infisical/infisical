import { type ReactNode } from "react";
import { Card, CardContent } from "@infisical/cipher/ui/card";
import { Halftone } from "@infisical/cipher/ui/halftone";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline } from "@infisical/cipher/ui/layout";
import { SmallText, Text } from "@infisical/cipher/ui/text";

import { ProjectType } from "@app/hooks/api/projects/types";

import { ProviderIcon } from "../../components/provider-icon";
import { productOf } from "../../shell/navigation";

import css from "./home.module.css";

const EXAMPLE_AGENTS = ["Claude.svg", "OpenAI.png"];
const EXAMPLE_SERVICES = ["GitHub.png", "Linear.svg", "Notion.svg"];

const Examples = ({ images, children }: { images: string[]; children?: ReactNode }) => (
  <Inline gap={8} align="center" wrap={false} className={css.examples} aria-hidden>
    {images.map((image) => (
      <ProviderIcon key={image} icon={image} alt="" size="md" />
    ))}
    {children}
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
  /** What belongs at this end, until there is a status to show. */
  hint: string;
}) => (
  <li className={css.stop}>
    {media}
    <div className={css.stopText}>
      <Text>{title}</Text>
      <SmallText muted={!status}>{status ?? hint}</SmallText>
    </div>
  </li>
);

const Connector = () => (
  <li className={css.connector} aria-hidden>
    <Icon name="arrow-right" size={14} />
  </li>
);

/**
 * How a request travels, which is also the project's state: each stop says what belongs there until it has something of
 * its own to show.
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
          media={
            agents?.media ?? (
              <Examples images={EXAMPLE_AGENTS}>
                <Icon name="terminal" size={20} />
              </Examples>
            )
          }
          status={agents?.status}
          hint="Apps, CLI or sandboxes"
        />
        <Connector />
        <li className={css.vault}>
          <Halftone tone="accent" seed="agent-vault-home" width={96} height={64} ambient />
          <Icon name={productOf(ProjectType.AgentVault).icon} size={24} />
          <div className={css.stopText}>
            <Text>Agent Vault</Text>
            {infrastructure || <SmallText muted>Adds the credential, logs the request</SmallText>}
          </div>
        </li>
        <Connector />
        <Stop
          title={isProjectWide ? "Services" : "Your services"}
          media={services?.media ?? <Examples images={EXAMPLE_SERVICES} />}
          status={services?.status}
          hint="MCP, APIs or databases"
        />
      </ol>
    </CardContent>
  </Card>
);
