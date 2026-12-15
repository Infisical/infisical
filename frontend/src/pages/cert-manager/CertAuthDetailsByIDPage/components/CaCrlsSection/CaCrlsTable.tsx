import { format } from "date-fns";
import FileSaver from "file-saver";
import { ClipboardListIcon, DownloadIcon, EllipsisIcon } from "lucide-react";

import { copyToClipboardOrNotify } from "@app/components/notifications";
import {
  CopyButton,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  Loader,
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
import { useGetCaCrls } from "@app/hooks/api";

type Props = {
  caId: string;
  caName: string;
};

const formatFullTimestamp = (date: string) => format(new Date(date), "MMM dd, yyyy HH:mm:ss zzz");

export const CaCrlsTable = ({ caId, caName }: Props) => {
  const { data: caCrls, isPending } = useGetCaCrls(caId);

  const downloadTxtFile = (filename: string, content: string) => {
    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    FileSaver.saveAs(blob, filename);
  };

  if (isPending) {
    return (
      <div className="flex h-40 w-full items-center justify-center">
        <Loader />
      </div>
    );
  }

  if (!caCrls?.length) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyTitle>This CA does not have any CRLs</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Distribution Point URL</TableHead>
          <TableHead className="w-px">CRL Number</TableHead>
          <TableHead className="w-px">Last Updated</TableHead>
          <TableHead className="w-px">Next Update</TableHead>
          <TableHead className="w-5" />
        </TableRow>
      </TableHeader>
      <TableBody>
        {caCrls.map(({ id, crl, crlNumber, thisUpdate, nextUpdate }) => {
          const crlUrl = `${window.origin}/api/v1/cert-manager/crl/${id}/der`;
          return (
            <TableRow key={`ca-crl-${id}`} className="group">
              <TableCell className="max-w-0">
                <div className="flex items-center gap-1">
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="truncate">{crlUrl}</span>
                    </TooltipTrigger>
                    <TooltipContent>{crlUrl}</TooltipContent>
                  </Tooltip>
                  <CopyButton
                    value={crlUrl}
                    ariaLabel="Copy distribution point URL"
                    className="shrink-0 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
                  />
                </div>
              </TableCell>
              <TableCell>{crlNumber ?? "-"}</TableCell>
              <TableCell>
                <Tooltip>
                  <TooltipTrigger>
                    <time dateTime={thisUpdate}>{format(new Date(thisUpdate), "yyyy-MM-dd")}</time>
                  </TooltipTrigger>
                  <TooltipContent>{formatFullTimestamp(thisUpdate)}</TooltipContent>
                </Tooltip>
              </TableCell>
              <TableCell>
                <Tooltip>
                  <TooltipTrigger>
                    <time dateTime={nextUpdate}>{format(new Date(nextUpdate), "yyyy-MM-dd")}</time>
                  </TooltipTrigger>
                  <TooltipContent>{formatFullTimestamp(nextUpdate)}</TooltipContent>
                </Tooltip>
              </TableCell>
              <TableCell>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton variant="ghost" size="xs">
                      <EllipsisIcon />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      onClick={async (e) => {
                        e.stopPropagation();
                        await copyToClipboardOrNotify(crlUrl);
                      }}
                    >
                      <ClipboardListIcon />
                      Copy CRL URL
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onClick={(e) => {
                        e.stopPropagation();
                        downloadTxtFile(
                          crlNumber === null
                            ? `${caName}-crl.pem`
                            : `${caName}-crl-${crlNumber}.pem`,
                          crl
                        );
                      }}
                    >
                      <DownloadIcon />
                      Download CRL
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
};
