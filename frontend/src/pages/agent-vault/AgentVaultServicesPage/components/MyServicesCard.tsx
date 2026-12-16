import { Fragment, ReactNode } from "react";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  KeyIcon,
  LinkIcon,
  MoreHorizontalIcon,
  SearchIcon,
  TriangleAlertIcon,
  XIcon
} from "lucide-react";

import {
  MCP_APP_UNAVAILABLE_LABEL,
  mcpAppUnavailableReason
} from "@app/components/agent-vault/mcpAppAvailability";
import { hostPatternOf } from "@app/components/agent-vault/service-sheet/serviceSchema";
import {
  missingScopesReasonOf,
  reconnectReasonOf,
  ServiceConnection,
  serviceConnectionOf,
  serviceTargetText,
  signedInAsOf,
  UNAVAILABLE_REASON
} from "@app/components/agent-vault/serviceConnection";
import { ServiceIcon } from "@app/components/agent-vault/ServiceIconStack";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  DocumentationLinkBadge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Skeleton,
  Spinner,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { TAgentVaultService } from "@app/hooks/api/agentVault/types";
import { AgentVaultDocsUrls } from "@app/pages/agent-vault/agent-vault-docs-urls";

// The sign-in the page has open and the connection it is saving, each shown in its own service's row.
export type TActiveSignIn = {
  waitingServiceId: string | null;
  savingServiceId: string | null;
  onCancel: () => void;
};

const ConnectionCell = ({
  service,
  signIn,
  onConnect
}: {
  service: TAgentVaultService;
  signIn?: TActiveSignIn;
  onConnect: (service: TAgentVaultService) => void;
}) => {
  if (signIn?.savingServiceId === service.id)
    return (
      <div className="flex items-center gap-1.5">
        <Spinner size="xs" variant="av" />
        <span className="text-sm text-muted">Connecting</span>
      </div>
    );
  if (signIn && signIn.waitingServiceId === service.id)
    return (
      <div className="flex items-center gap-1.5">
        <Spinner size="xs" variant="av" />
        <span className="text-sm text-muted">Signing In</span>
        <IconButton
          variant="ghost"
          size="2xs"
          aria-label="Cancel sign-in"
          onClick={signIn.onCancel}
        >
          <XIcon />
        </IconButton>
      </div>
    );
  const connection = serviceConnectionOf(service);
  if (connection === ServiceConnection.Connected)
    return (
      <Badge variant="success">
        <CircleCheckIcon />
        Connected
      </Badge>
    );
  if (connection === ServiceConnection.Unavailable)
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="neutral">
            <CircleAlertIcon />
            Unavailable
          </Badge>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">{UNAVAILABLE_REASON}</TooltipContent>
      </Tooltip>
    );
  if (connection === ServiceConnection.MissingScopes)
    return (
      <div className="flex items-center gap-2">
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="warning">
              <TriangleAlertIcon />
              Missing Scopes
            </Badge>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs">{missingScopesReasonOf(service)}</TooltipContent>
        </Tooltip>
        <Button variant="outline" size="xs" onClick={() => onConnect(service)}>
          <LinkIcon />
          Reconnect
        </Button>
      </div>
    );
  if (connection === ServiceConnection.NeedsReconnect)
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="outline" size="xs" onClick={() => onConnect(service)}>
            <LinkIcon />
            Reconnect
          </Button>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">{reconnectReasonOf(service)}</TooltipContent>
      </Tooltip>
    );
  return (
    <Button variant="outline" size="xs" onClick={() => onConnect(service)}>
      <LinkIcon />
      Connect
    </Button>
  );
};

type TGroup = { id: string; label: string; services: TAgentVaultService[]; count?: number };

type Props = {
  // A count is left out when the page can't give an exact one.
  connected: { services: TAgentVaultService[]; count?: number };
  notConnected: { services: TAgentVaultService[]; count?: number };
  // Off when a filter leaves one group, whose header would only repeat the filter.
  grouped: boolean;
  search: string;
  onSearchChange: (search: string) => void;
  // Filters the page owns, shown beside the search.
  filters?: ReactNode;
  // Whether the search or a filter narrows the list, for the empty state.
  isFiltered: boolean;
  isPending: boolean;
  // Set when the list couldn't be read, so a failure never looks like an empty list.
  onRetryLoad?: () => void;
  // Shown under the rows, such as a note that a group was cut off.
  footnote?: ReactNode;
  signIn?: TActiveSignIn;
  // Connect, Reconnect and Missing Scopes: an OAuth service can go straight to its sign-in.
  onConnect: (service: TAgentVaultService) => void;
  // The caller's saved connection, to see or remove it.
  onManageConnection: (service: TAgentVaultService) => void;
  // Set once an MCP gateway has connected, so the MCP services apps can't use through it say so.
  marksAppAvailability?: boolean;
};

// The services granted to the caller, grouped by whether their sessions can use them yet.
export const MyServicesCard = ({
  connected,
  notConnected,
  grouped,
  search,
  onSearchChange,
  filters,
  isFiltered,
  isPending,
  onRetryLoad,
  footnote,
  signIn,
  onConnect,
  onManageConnection,
  marksAppAvailability = false
}: Props) => {
  const groups: TGroup[] = [
    { id: "connected", label: "Connected", ...connected },
    { id: "not-connected", label: "Not Connected", ...notConnected }
  ].filter((group) => group.services.length > 0);
  const columnCount = 4;
  const needsCaller = notConnected.services.some(
    (service) => serviceConnectionOf(service) !== ServiceConnection.Unavailable
  );
  let description = "Connect each service to let your sessions use it.";
  const total =
    connected.count === undefined || notConnected.count === undefined
      ? undefined
      : connected.count + notConnected.count;
  if (!isPending && !onRetryLoad && total)
    description = `${connected.count} of ${total} connected.${
      needsCaller ? " Connect the rest to let your sessions use them." : ""
    }`;

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          Services
          <DocumentationLinkBadge href={AgentVaultDocsUrls.services} />
        </CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>

      {(connected.services.length + notConnected.services.length > 0 || isFiltered) && (
        <CardContent className="flex gap-2">
          <InputGroup>
            <InputGroupAddon>
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Search services"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Search services..."
            />
          </InputGroup>
          {filters}
        </CardContent>
      )}

      {onRetryLoad && (
        <CardContent>
          <Empty className="border">
            <EmptyHeader>
              <EmptyTitle>Couldn&apos;t load services</EmptyTitle>
              <EmptyDescription>Check your connection and try again.</EmptyDescription>
            </EmptyHeader>
            <Button variant="outline" onClick={onRetryLoad}>
              Try Again
            </Button>
          </Empty>
        </CardContent>
      )}
      {!onRetryLoad && !isPending && groups.length === 0 && (
        <CardContent>
          <Empty className="border">
            <EmptyHeader>
              <EmptyTitle>
                {isFiltered ? "No services match your search" : "No services granted to you"}
              </EmptyTitle>
              <EmptyDescription>
                {isFiltered
                  ? "Try a different search term or filter."
                  : "Ask an admin to grant you the services you need, directly or through an access bundle."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </CardContent>
      )}
      {!onRetryLoad && (isPending || groups.length > 0) && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead isTruncatable className="w-1/2">
                Service
              </TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Credential</TableHead>
              <TableHead variant="action" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {isPending &&
              Array.from({ length: 3 }).map((_, index) => (
                // eslint-disable-next-line react/no-array-index-key
                <TableRow key={`service-skeleton-${index}`}>
                  {Array.from({ length: columnCount - 1 }).map((__, cell) => (
                    // eslint-disable-next-line react/no-array-index-key
                    <TableCell key={`service-skeleton-${index}-${cell}`}>
                      <Skeleton className="h-4 w-full" />
                    </TableCell>
                  ))}
                  <TableCell variant="action" />
                </TableRow>
              ))}
            {!isPending &&
              groups.map((group) => (
                <Fragment key={group.id}>
                  {grouped && (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={columnCount} className="bg-container-hover">
                        <span className="text-sm font-medium">{group.label}</span>
                        {group.count !== undefined && (
                          <span className="ml-2 text-sm text-muted">{group.count}</span>
                        )}
                      </TableCell>
                    </TableRow>
                  )}
                  {group.services.map((service) => {
                    const signedInAs = signedInAsOf(service);
                    return (
                      <TableRow key={service.id}>
                        <TableCell isTruncatable className="min-w-64">
                          <div className="flex items-center gap-2">
                            <ServiceIcon
                              hostPattern={hostPatternOf(service)}
                              serviceType={service.type}
                            />
                            <span className="truncate" title={service.description ?? service.name}>
                              {service.name}
                            </span>
                            {marksAppAvailability && mcpAppUnavailableReason(service) && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span className="shrink-0">
                                    <Badge variant="neutral">{MCP_APP_UNAVAILABLE_LABEL}</Badge>
                                  </span>
                                </TooltipTrigger>
                                <TooltipContent className="max-w-xs">
                                  {mcpAppUnavailableReason(service)} Apps connected through an MCP
                                  gateway can&apos;t use it yet.
                                </TooltipContent>
                              </Tooltip>
                            )}
                            <span
                              className="min-w-0 flex-1 basis-0 truncate font-mono text-xs text-muted"
                              title={serviceTargetText(service)}
                            >
                              {serviceTargetText(service)}
                            </span>
                          </div>
                        </TableCell>
                        <TableCell>
                          <ConnectionCell service={service} signIn={signIn} onConnect={onConnect} />
                        </TableCell>
                        <TableCell>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span
                                className={signedInAs.shared ? "text-sm text-muted" : "text-sm"}
                              >
                                {signedInAs.label}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-xs">
                              {signedInAs.reason}
                            </TooltipContent>
                          </Tooltip>
                        </TableCell>
                        <TableCell variant="action">
                          {service.personalValues && (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <IconButton
                                  variant="ghost"
                                  size="xs"
                                  aria-label="Open service actions"
                                >
                                  <MoreHorizontalIcon />
                                </IconButton>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent sideOffset={2} align="end">
                                <DropdownMenuItem onClick={() => onManageConnection(service)}>
                                  <KeyIcon />
                                  {service.personalValues.isConfigured
                                    ? "Manage My Connection"
                                    : "Connect"}
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </Fragment>
              ))}
          </TableBody>
        </Table>
      )}
      {footnote && <CardContent className="text-sm text-muted">{footnote}</CardContent>}
    </Card>
  );
};
