import { useState } from "react";
import { format, formatDistanceToNow } from "date-fns";
import { ActivityIcon, AlertCircleIcon } from "lucide-react";

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  CopyButton,
  Empty,
  EmptyHeader,
  EmptyTitle,
  PageLoader,
  Pagination,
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
import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";
import { useGetHoneyTokenEvents } from "@app/hooks/api/honeyTokens/queries";

type Props = {
  honeyTokenId: string;
  type: HoneyTokenType;
  projectId: string;
};

const DEFAULT_PER_PAGE = 25;

const UserAgentCell = ({ userAgent }: { userAgent?: string }) => {
  if (!userAgent) return <TableCell>—</TableCell>;

  return (
    <TableCell className="max-w-[150px]" isTruncatable>
      <div className="flex items-center gap-1">
        <span className="block truncate">{userAgent}</span>
        <Tooltip>
          <TooltipTrigger asChild>
            <CopyButton value={userAgent} ariaLabel="Copy user agent" className="shrink-0" />
          </TooltipTrigger>
          <TooltipContent>Copy user agent</TooltipContent>
        </Tooltip>
      </div>
    </TableCell>
  );
};

export const HoneyTokenEventsSection = ({ honeyTokenId, type, projectId }: Props) => {
  // OpenAI reports only when a key was last used, with no request details.
  const isFirstUseOnly = type === HoneyTokenType.OpenAI;
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(DEFAULT_PER_PAGE);

  const { data, isError, isPending, refetch } = useGetHoneyTokenEvents({
    honeyTokenId,
    projectId,
    offset: (page - 1) * perPage,
    limit: perPage
  });

  const events = data?.events;
  const totalCount = data?.totalCount ?? 0;

  return (
    <div>
      <div className="mb-4 flex items-center gap-2">
        <ActivityIcon size={16} className="text-muted" />
        <p className="text-sm font-medium">Events</p>
        {totalCount > 0 && (
          <Badge variant="neutral" className="text-xs">
            {totalCount}
          </Badge>
        )}
      </div>

      {isPending && (
        <div className="flex min-h-24 items-center justify-center" role="status">
          <PageLoader />
          <span className="sr-only">Loading honey token events</span>
        </div>
      )}

      {!isPending && isError && (
        <Alert variant="danger">
          <AlertCircleIcon />
          <AlertTitle>Honey token events could not be loaded</AlertTitle>
          <AlertDescription>
            <p>Check your connection and try again.</p>
            <Button variant="outline" size="sm" onClick={() => refetch()}>
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {!isPending && !isError && (!events || events.length === 0) && (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>No events recorded yet</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}

      {!isPending && !isError && events && events.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Timestamp</TableHead>
              <TableHead>Action</TableHead>
              {isFirstUseOnly ? (
                <>
                  <TableHead>Key ID</TableHead>
                  <TableHead>Detected</TableHead>
                </>
              ) : (
                <>
                  <TableHead>Region</TableHead>
                  <TableHead>IP Address</TableHead>
                  <TableHead>User Agent</TableHead>
                </>
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {events.map((event) => {
              const meta = event.metadata;
              const eventDate = meta?.eventTime
                ? new Date(meta.eventTime)
                : new Date(event.createdAt);

              return (
                <TableRow key={event.id}>
                  <TableCell className="whitespace-nowrap">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span>{formatDistanceToNow(eventDate, { addSuffix: true })}</span>
                      </TooltipTrigger>
                      <TooltipContent>
                        {format(eventDate, "MMMM do, yyyy 'at' h:mm:ss a")}
                      </TooltipContent>
                    </Tooltip>
                  </TableCell>
                  <TableCell>
                    {meta?.eventName ? <Badge variant="neutral">{meta.eventName}</Badge> : "—"}
                  </TableCell>
                  {isFirstUseOnly ? (
                    <>
                      <TableCell className="font-mono text-xs">{meta?.keyId ?? "—"}</TableCell>
                      <TableCell className="whitespace-nowrap">
                        {formatDistanceToNow(new Date(meta?.detectedAt ?? event.createdAt), {
                          addSuffix: true
                        })}
                      </TableCell>
                    </>
                  ) : (
                    <>
                      <TableCell className="whitespace-nowrap">{meta?.awsRegion ?? "—"}</TableCell>
                      <TableCell>{meta?.sourceIp ?? "—"}</TableCell>
                      <UserAgentCell userAgent={meta?.userAgent} />
                    </>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}

      {!isPending && !isError && totalCount > 0 && (
        <Pagination
          count={totalCount}
          page={page}
          perPage={perPage}
          onChangePage={setPage}
          onChangePerPage={(newPerPage) => {
            const totalPages = Math.ceil(totalCount / newPerPage);
            if (page > totalPages) setPage(totalPages);
            setPerPage(newPerPage);
          }}
          perPageList={[25, 50, 100]}
        />
      )}
    </div>
  );
};
