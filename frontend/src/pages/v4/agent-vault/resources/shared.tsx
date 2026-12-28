import {
  type HTMLAttributes,
  type ReactNode,
  type Ref,
  useLayoutEffect,
  useRef,
  useState
} from "react";
import type { CipherLinkTarget } from "@infisical/cipher/lib/link";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@infisical/cipher/ui/hover-card";
import { Icon, type IconSource } from "@infisical/cipher/ui/icon";
import { Inline, InlineItem, Stack } from "@infisical/cipher/ui/layout";
import { List, ListRow } from "@infisical/cipher/ui/list";
import { RowButton, RowLink } from "@infisical/cipher/ui/row-link";
import { Meta, SmallText } from "@infisical/cipher/ui/text";
import { Tooltip, TooltipText } from "@infisical/cipher/ui/tooltip";

import { mcpAppUnavailableReason } from "@app/components/agent-vault/mcpAppAvailability";
import { hostPatternOf } from "@app/components/agent-vault/service-sheet/serviceSchema";
import { serviceTargetText } from "@app/components/agent-vault/serviceConnection";
import { isInfisicalDomain } from "@app/helpers/agentVaultSessionLogs";
import { findAnyTemplateForHostPattern } from "@app/helpers/agentVaultTemplates";
import { AgentVaultServiceType, isNativeServiceType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { ProviderIcon } from "../../components/provider-icon";
import { formatDay, formatMoment, NATIVE_SERVICE_META, targetOf } from "./agent-vault-utils";

import css from "./resources.module.css";

export const DateCell = ({ value }: { value: string }) => (
  <Tooltip content={formatMoment(value)}>
    <Meta mono={false} tabIndex={0}>
      {formatDay(value)}
    </Meta>
  </Tooltip>
);

type TServiceIcon = {
  key: string;
  label: string;
  image?: string;
  icon?: IconSource;
};

const labelOf = (pattern: string) => {
  const trimmed = pattern.trim();
  const host = trimmed.startsWith("[")
    ? trimmed.slice(0, trimmed.indexOf("]") + 1)
    : trimmed.split(":")[0];
  return host || trimmed;
};

const INFISICAL_ICON: TServiceIcon = {
  key: "host:Infisical",
  label: "Infisical",
  image: "Infisical.png"
};

const iconFromHostPattern = (hostPattern: string): TServiceIcon => {
  const template = findAnyTemplateForHostPattern(hostPattern);
  if (!template && isInfisicalDomain(labelOf(hostPattern))) return INFISICAL_ICON;
  const label = template?.name ?? labelOf(hostPattern);
  return { key: `host:${label}`, label, image: template?.image };
};

const iconOf = ({
  hostPattern,
  serviceType
}: {
  hostPattern?: string | null;
  serviceType?: AgentVaultServiceType | null;
}): TServiceIcon => {
  if (isNativeServiceType(serviceType)) {
    const meta = NATIVE_SERVICE_META[serviceType];
    return {
      key: `type:${serviceType}`,
      label: meta.label,
      image: meta.image,
      icon: meta.icon
    };
  }
  if (hostPattern) return iconFromHostPattern(hostPattern);
  return { key: "service", label: "Service", icon: "server" };
};

const Glyph = ({ icon }: { icon: TServiceIcon }) => (
  <span className={css.glyph} aria-hidden>
    {icon.image ? (
      <ProviderIcon icon={icon.image} alt="" size="sm" />
    ) : (
      <Icon icon={icon.icon ?? "globe"} />
    )}
  </span>
);

export const ServiceIcon = ({
  hostPattern,
  serviceType
}: {
  hostPattern?: string | null;
  serviceType?: AgentVaultServiceType | null;
}) => <Glyph icon={iconOf({ hostPattern, serviceType })} />;

// A service row's icon, for a table column's media slot.
export const serviceMedia = (service: TAgentVaultService) => (
  <ServiceIcon hostPattern={hostPatternOf(service)} serviceType={service.type} />
);

// The description shows on hover, so the row stays one line. With onOpen, the name is the row's button.
export const ServiceNameCell = ({
  service,
  onOpen
}: {
  service: TAgentVaultService;
  onOpen?: () => void;
}) => {
  const line = (
    <Inline gap={8} align="center" wrap={false}>
      <span title={service.description ?? service.name} className={css.name}>
        {service.name}
      </span>
      <Meta mono truncate title={targetOf(service)} className={css.inlineTarget}>
        {serviceTargetText(service)}
      </Meta>
    </Inline>
  );
  if (!onOpen) return line;
  // The button holds the host too, so its expand glyph follows the host rather than sitting between it and the name.
  return <RowButton onClick={onOpen}>{line}</RowButton>;
};

export const AccessBundlesHint = ({
  bundles
}: {
  bundles?: readonly { id: string; name: string }[];
}) => {
  if (!bundles?.length) return null;
  const content = `${bundles.length === 1 ? "Access bundle" : "Access bundles"}: ${bundles
    .map((bundle) => bundle.name)
    .join(", ")}`;
  return (
    // Above a row's click cover, so a row that opens a sheet still shows the names on hover.
    <TooltipText content={content} className={css.bundlesHint} data-row-interactive>
      <Icon name="package" size="var(--cipher-size-icon-caption)" label={content} />
    </TooltipText>
  );
};

// A description follows its name on the same line, as a service's host does, so every row stays one line tall.
export const NameAndDescription = ({
  name,
  description,
  children
}: {
  name: string;
  description?: string | null;
  children?: ReactNode;
}) => (
  <Inline gap={8} align="center" wrap={false}>
    <span title={name} className={css.name}>
      {name}
    </span>
    {description && (
      <Meta mono={false} truncate title={description} className={css.inlineTarget}>
        {description}
      </Meta>
    )}
    {children}
  </Inline>
);

export const SkillNameCell = ({
  skill,
  bundles,
  link
}: {
  skill: { name: string; description?: string | null };
  bundles?: readonly { id: string; name: string }[];
  // The URL that opens the skill's sheet, so the row also opens in a new tab.
  link: CipherLinkTarget;
}) => (
  <RowLink link={link} opens="panel">
    <NameAndDescription name={skill.name} description={skill.description}>
      {/* Inside the link so it comes before the expand glyph. In a table row a tooltip trigger is no tab stop, so this nests no control in the link. */}
      <AccessBundlesHint bundles={bundles} />
    </NameAndDescription>
  </RowLink>
);

export const AppAvailabilityBadge = ({ service }: { service: TAgentVaultService }) => {
  const reason = mcpAppUnavailableReason(service);
  if (!reason) return null;
  return (
    <Badge tone="soft" reason={`${reason} Apps connected through an MCP gateway can't use it yet.`}>
      Not available to apps
    </Badge>
  );
};

export type TServiceGlyphItem = {
  key: string;
  name: string;
  detail?: string | null;
  hostPattern?: string | null;
  type?: AgentVaultServiceType | null;
};

const GLYPHS_SHOWN = 3;

// Hosts without a logo all draw the same globe, so services collapse by what they draw, not by host.
const glyphKey = (icon: TServiceIcon) => {
  if (icon.image) return `image:${icon.image}`;
  if (icon.icon === undefined) return "icon:globe";
  return typeof icon.icon === "string" ? `icon:${icon.icon}` : icon.key;
};

export const ServiceGlyphList = ({
  label,
  services
}: {
  label: string;
  services: TServiceGlyphItem[];
}) => {
  if (!services.length) return null;
  const rows = services.map((service) => {
    const icon = iconOf({ hostPattern: service.hostPattern, serviceType: service.type });
    // A host without a logo is labeled with the host itself, which would only repeat the name.
    const isNamedProvider = Boolean(icon.image || icon.icon) && icon.label !== service.name;
    return {
      ...service,
      icon,
      detail: service.detail ?? (isNamedProvider ? icon.label : null)
    };
  });
  const glyphs = [...new Map(rows.map((row) => [glyphKey(row.icon), row.icon])).values()].sort(
    (a, b) => Number(Boolean(b.image)) - Number(Boolean(a.image))
  );
  // The list follows the collapsed glyphs, so each glyph's services sit together in the same order.
  const glyphOrder = new Map(glyphs.map((icon, index) => [glyphKey(icon), index]));
  const ordered = [...rows].sort(
    (a, b) => (glyphOrder.get(glyphKey(a.icon)) ?? 0) - (glyphOrder.get(glyphKey(b.icon)) ?? 0)
  );
  const shown = glyphs.slice(0, GLYPHS_SHOWN);
  const more = services.length - shown.length;
  const count = `${services.length} ${services.length === 1 ? "service" : "services"}`;

  return (
    <HoverCard openDelay={150} closeDelay={100}>
      <HoverCardTrigger asChild>
        <Inline
          gap={8}
          align="center"
          wrap={false}
          tabIndex={0}
          role="group"
          aria-label={`${label}: ${ordered.map((service) => service.name).join(", ")}`}
          style={{ width: "fit-content" }}
          data-service-glyphs
          data-row-interactive
        >
          {shown.map((icon) => (
            <Glyph key={glyphKey(icon)} icon={icon} />
          ))}
          {more > 0 && <Meta>{`+${more}`}</Meta>}
        </Inline>
      </HoverCardTrigger>
      <HoverCardContent align="start">
        <Stack gap={8}>
          <SmallText muted>{count}</SmallText>
          <List label={label} variant="bare" size="sm">
            {ordered.map((row) => (
              <ListRow
                key={row.key}
                value={row.key}
                label={row.name}
                title={row.name}
                description={row.detail ?? undefined}
                media={<Glyph icon={row.icon} />}
              />
            ))}
          </List>
        </Stack>
      </HoverCardContent>
    </HoverCard>
  );
};

export type TNameListItem = {
  id: string;
  name: string;
  media: ReactNode;
  tooltip?: string;
  detail?: string | null;
};

const NameLine = ({
  item,
  truncate,
  ref,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  item: TNameListItem;
  truncate: boolean;
  ref?: Ref<HTMLDivElement>;
}) => (
  <Inline
    ref={ref}
    {...props}
    gap={8}
    align="center"
    wrap={false}
    tabIndex={truncate && item.tooltip ? 0 : undefined}
    style={{ minWidth: 0 }}
  >
    <InlineItem shrink={false}>{item.media}</InlineItem>
    <span className={truncate ? "truncate" : undefined}>{item.name}</span>
  </Inline>
);

// Counts how many items fit whole before a "+N" overflow, keeping at least the first. The measure
// element holds every item at full width, then the fixedCount nodes that always show, then the
// overflow control, under a fitRow parent.
export const useFittingCount = (
  wrap: boolean,
  shown: number,
  items: readonly unknown[],
  fixedCount = 0
) => {
  const rowRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [fitting, setFitting] = useState(shown);

  useLayoutEffect(() => {
    const row = rowRef.current;
    const measure = measureRef.current;
    if (wrap || !row || !measure) return undefined;
    const fit = () => {
      const nodes = Array.from(measure.children);
      const moreWidth = nodes.pop()?.getBoundingClientRect().width ?? 0;
      const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
      const fixedWidth = nodes
        .splice(nodes.length - fixedCount)
        .reduce((sum, node) => sum + gap + node.getBoundingClientRect().width, 0);
      const widths = nodes.map((node) => node.getBoundingClientRect().width);
      const room = row.clientWidth + 0.5 - fixedWidth;
      const limit = Math.min(shown, widths.length);
      const total = widths.reduce((sum, width, index) => sum + (index ? gap : 0) + width, 0);
      if (limit === widths.length && total <= room) {
        setFitting(limit);
        return;
      }
      let used = 0;
      let count = 0;
      for (let index = 0; index < limit; index += 1) {
        const next = used + (index ? gap : 0) + widths[index];
        if (next + gap + moreWidth > room) break;
        used = next;
        count = index + 1;
      }
      setFitting(Math.max(1, count));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    Array.from(measure.children).forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [wrap, shown, items, fixedCount]);

  return { rowRef, measureRef, count: wrap ? shown : Math.min(fitting, shown) };
};

const MoreNames = ({
  label,
  caption,
  items
}: {
  label: string;
  caption: string;
  items: TNameListItem[];
}) => (
  <HoverCard openDelay={150} closeDelay={100}>
    <HoverCardTrigger asChild>
      <Button variant="link" underline="hover" data-row-interactive>
        {`+${items.length} more`}
      </Button>
    </HoverCardTrigger>
    <HoverCardContent align="start">
      <Stack gap={8}>
        <SmallText muted>{caption}</SmallText>
        <List label={label} variant="bare" size="sm">
          {items.map((item) => (
            <ListRow
              key={item.id}
              value={item.id}
              label={item.name}
              title={item.name}
              description={item.detail ?? undefined}
              media={item.media}
            />
          ))}
        </List>
      </Stack>
    </HoverCardContent>
  </HoverCard>
);

export const NameList = ({
  label,
  caption,
  shown,
  items,
  wrap = true
}: {
  label: string;
  caption: string;
  shown: number;
  items: TNameListItem[];
  wrap?: boolean;
}) => {
  const { rowRef, measureRef, count } = useFittingCount(wrap, shown, items);
  const more = items.slice(count);
  return (
    <Inline
      ref={rowRef}
      gap={16}
      align="center"
      wrap={wrap}
      className={wrap ? undefined : css.fitRow}
    >
      {items.slice(0, count).map((item) =>
        item.tooltip ? (
          <Tooltip key={item.id} content={item.tooltip}>
            <NameLine item={item} truncate />
          </Tooltip>
        ) : (
          <NameLine key={item.id} item={item} truncate />
        )
      )}
      {more.length > 0 && <MoreNames label={label} caption={caption} items={more} />}
      {!wrap && (
        <div ref={measureRef} className={css.fitMeasure} aria-hidden inert>
          {items.map((item) => (
            <NameLine key={item.id} item={item} truncate={false} />
          ))}
          <Button variant="link" underline="hover" tabIndex={-1}>
            {`+${items.length} more`}
          </Button>
        </div>
      )}
    </Inline>
  );
};

// Outline badges on one line that fold into "+N more" when they don't fit. The trailing badge
// always shows after them.
export const BadgeList = ({
  label,
  caption,
  items,
  trailing
}: {
  label: string;
  caption: string;
  items: { id: string; name: string; icon: IconSource }[];
  trailing?: ReactNode;
}) => {
  const { rowRef, measureRef, count } = useFittingCount(
    false,
    items.length,
    items,
    trailing ? 1 : 0
  );
  // Only the shown badges collapse: the measured copies keep their full width, or every item would seem to fit.
  const badges = (collapse: boolean) =>
    items.map((item) => (
      <Badge key={item.id} tone="outline" icon={item.icon} collapse={collapse}>
        {item.name}
      </Badge>
    ));
  const more = items
    .slice(count)
    .map((item) => ({ id: item.id, name: item.name, media: <Icon icon={item.icon} /> }));
  return (
    <Inline ref={rowRef} gap={6} align="center" wrap={false} className={css.fitRow}>
      {badges(true).slice(0, count)}
      {more.length > 0 && <MoreNames label={label} caption={caption} items={more} />}
      {trailing}
      <div ref={measureRef} className={css.fitMeasure} aria-hidden inert>
        {badges(false)}
        {trailing}
        <Button variant="link" underline="hover" tabIndex={-1}>
          {`+${items.length} more`}
        </Button>
      </div>
    </Inline>
  );
};

// A DataTable secondary line truncates without a hover title, so the span carries the full text.
export const descriptionLine = (description?: string | null, className?: string) =>
  description ? (
    <span title={description} className={className}>
      {description}
    </span>
  ) : undefined;
