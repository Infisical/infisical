import { useState } from "react";
import { TilePicker, type TilePickerItem } from "@infisical/cipher/patterns/tile-picker";
import { Stack } from "@infisical/cipher/ui/layout";
import { ToggleGroup, ToggleGroupItem } from "@infisical/cipher/ui/toggle-group";

import {
  AGENT_VAULT_MCP_TEMPLATES,
  AGENT_VAULT_TEMPLATES,
  type AgentVaultTemplate,
  AgentVaultTemplateCategory,
  POPULAR_AGENT_VAULT_TEMPLATES
} from "@app/helpers/agentVaultTemplates";
import {
  AGENT_VAULT_NATIVE_SERVICE_TYPES,
  AgentVaultServiceType,
  isNativeServiceType
} from "@app/hooks/api/agentVault/enums";

import { ProviderIcon } from "../../components/provider-icon";
import { NATIVE_SERVICE_META } from "./agent-vault-utils";

type TTemplateItem = TilePickerItem & {
  template: AgentVaultTemplate | null;
  serviceType: AgentVaultServiceType;
};

enum TypeFilter {
  All = "all",
  Mcp = "mcp",
  Http = "http",
  Native = "native"
}

const TYPE_FILTERS = [
  { value: TypeFilter.All, label: "All" },
  { value: TypeFilter.Mcp, label: "MCP" },
  { value: TypeFilter.Http, label: "HTTP" },
  { value: TypeFilter.Native, label: "Databases" }
];

const MCP_CATEGORY = "MCP servers";
const NATIVE_CATEGORY = "Databases and other protocols";

const CATEGORY_ORDER: string[] = Object.values(AgentVaultTemplateCategory);

const typeFilterOf = (serviceType: AgentVaultServiceType) => {
  if (serviceType === AgentVaultServiceType.Mcp) return TypeFilter.Mcp;
  return isNativeServiceType(serviceType) ? TypeFilter.Native : TypeFilter.Http;
};

const ITEMS: TTemplateItem[] = [
  {
    value: "custom:mcp",
    title: "Custom MCP server",
    description: "Connect any remote MCP server by its URL.",
    category: MCP_CATEGORY,
    icon: "plus",
    popular: true,
    pinned: true,
    template: null,
    serviceType: AgentVaultServiceType.Mcp
  },
  {
    value: "custom:http",
    title: "Custom HTTP API",
    description: "Configure the hosts yourself.",
    category: "HTTP API",
    icon: "plus",
    popular: true,
    pinned: true,
    template: null,
    serviceType: AgentVaultServiceType.Http
  },
  ...[
    ...[...AGENT_VAULT_MCP_TEMPLATES].sort((first, second) =>
      first.name.localeCompare(second.name)
    ),
    ...[...AGENT_VAULT_TEMPLATES].sort(
      (first, second) =>
        CATEGORY_ORDER.indexOf(first.category) - CATEGORY_ORDER.indexOf(second.category) ||
        first.name.localeCompare(second.name)
    )
  ].map((template) => ({
    value: `${template.serviceType}:${template.key}`,
    title: template.name,
    description: template.description,
    category: template.serviceType === AgentVaultServiceType.Mcp ? MCP_CATEGORY : template.category,
    media: <ProviderIcon icon={template.image} alt="" size="fill" />,
    popular:
      template.serviceType !== AgentVaultServiceType.Mcp &&
      POPULAR_AGENT_VAULT_TEMPLATES.includes(template.key),
    keywords: [template.key, ...(template.aliases ?? [])],
    template,
    serviceType: template.serviceType
  })),
  ...AGENT_VAULT_NATIVE_SERVICE_TYPES.map((serviceType) => ({
    value: serviceType,
    title: NATIVE_SERVICE_META[serviceType].label,
    description: NATIVE_SERVICE_META[serviceType].description,
    category: NATIVE_CATEGORY,
    media: <ProviderIcon icon={NATIVE_SERVICE_META[serviceType].image} alt="" size="fill" />,
    keywords: [serviceType, ...NATIVE_SERVICE_META[serviceType].aliases],
    template: null,
    serviceType
  }))
];

export const ServiceTemplatePicker = ({
  onSelect
}: {
  onSelect: (template: AgentVaultTemplate | null, serviceType: AgentVaultServiceType) => void;
}) => {
  const [typeFilter, setTypeFilter] = useState(TypeFilter.All);
  const items =
    typeFilter === TypeFilter.All
      ? ITEMS
      : ITEMS.filter((item) => typeFilterOf(item.serviceType) === typeFilter).map((item) => ({
          ...item,
          popular: false
        }));
  return (
    <Stack gap={16}>
      <ToggleGroup
        type="single"
        width="full"
        aria-label="Service types"
        value={typeFilter}
        onValueChange={(next) => next && setTypeFilter(next as TypeFilter)}
      >
        {TYPE_FILTERS.map((filter) => (
          <ToggleGroupItem key={filter.value} value={filter.value}>
            {filter.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <TilePicker
        items={items}
        mediaStyle="logo"
        onSelect={(value) => {
          const item = ITEMS.find((entry) => entry.value === value);
          if (item) onSelect(item.template, item.serviceType);
        }}
        searchLabel="Search service templates"
        searchPlaceholder="Search templates, such as OpenAI, Linear MCP or PostgreSQL"
        groupBy="category"
        noun="templates"
      />
    </Stack>
  );
};
