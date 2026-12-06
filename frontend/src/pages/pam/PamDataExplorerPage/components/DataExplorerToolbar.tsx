import { useState } from "react";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  ClockIcon,
  PlusIcon,
  RefreshCwIcon,
  SaveIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UndoIcon
} from "lucide-react";

import { Button } from "@app/components/v3/generic/Button";
import { Popover, PopoverContent, PopoverTrigger } from "@app/components/v3/generic/Popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3/generic/Tooltip";

import type { ColumnInfo } from "../data-explorer-types";
import type { ExportFormat } from "../data-export";
import type { FilterCondition, SortCondition, SqlDialect } from "../sql-generation";
import { ExportDropdown } from "./ExportDropdown";
import { FilterPopover } from "./FilterPopover";
import { SortPopover } from "./SortPopover";

type DataExplorerToolbarProps = {
  columns: ColumnInfo[];
  filters: FilterCondition[];
  onFiltersChange: (filters: FilterCondition[]) => Promise<boolean>;
  sorts: SortCondition[];
  onSortsChange: (sorts: SortCondition[]) => void;
  changeCount: number;
  onSave: () => void;
  onDiscard: () => void;
  isSaving: boolean;
  onAddRecord: () => void;
  selectedRowCount: number;
  onDeleteSelected: () => void;
  totalCount: number | null;
  pageRowCount: number;
  offset: number;
  pageSize: number;
  rowLimitNotice: string | null;
  onOffsetChange: (offset: number) => void;
  onPageSizeChange: (size: number) => void;
  executionTimeMs: number | null;
  canEditRows: boolean;
  isDataLoading?: boolean;
  onRefresh: () => void;
  isRefreshing?: boolean;
  onExport: (format: ExportFormat) => void;
  onCopy: (format: ExportFormat) => void;
  hasData: boolean;
  dialect: SqlDialect;
};

export const DataExplorerToolbar = ({
  columns,
  filters,
  onFiltersChange,
  sorts,
  onSortsChange,
  changeCount,
  onSave,
  onDiscard,
  isSaving,
  onAddRecord,
  selectedRowCount,
  onDeleteSelected,
  totalCount,
  pageRowCount,
  rowLimitNotice,
  offset,
  pageSize,
  onOffsetChange,
  onPageSizeChange,
  executionTimeMs,
  canEditRows,
  isDataLoading = false,
  onRefresh,
  isRefreshing = false,
  onExport,
  onCopy,
  hasData,
  dialect
}: DataExplorerToolbarProps) => {
  // Max Rows Returned can cut a page short, so page by the rows that actually came back.
  const isRowLimited = rowLimitNotice !== null && pageRowCount > 0;
  const pageStep = isRowLimited ? pageRowCount : pageSize;
  const rangeEnd =
    totalCount === null || isRowLimited
      ? offset + pageRowCount
      : Math.min(offset + pageSize, totalCount);
  const rangeStart = rangeEnd <= offset ? 0 : offset + 1;
  let isLastPage: boolean;
  if (isRowLimited) isLastPage = totalCount !== null && rangeEnd >= totalCount;
  else if (totalCount === null) isLastPage = pageRowCount < pageSize;
  else isLastPage = offset + pageSize >= totalCount;

  return (
    // oxlint-disable-next-line jsx-a11y/interactive-supports-focus -- focus belongs to the toolbar's controls
    <div
      role="toolbar"
      data-grid-popover=""
      className="flex items-center justify-between border-b border-border px-3 py-1.5"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-center gap-2">
        <FilterPopover
          columns={columns}
          filters={filters}
          onFiltersChange={onFiltersChange}
          dialect={dialect}
        />
        <SortPopover
          columns={columns}
          sorts={sorts}
          onSortsChange={onSortsChange}
          disabled={isDataLoading}
        />

        {canEditRows && (
          <>
            <div className="h-4 w-px bg-border" />
            <Button variant="outline" size="xs" onClick={onAddRecord} className="gap-1">
              <PlusIcon className="size-3" />
              Add record
            </Button>
          </>
        )}

        {selectedRowCount > 0 && canEditRows && (
          <Button variant="danger" size="xs" onClick={onDeleteSelected} className="gap-1">
            <Trash2Icon className="size-3" />
            Delete {selectedRowCount} record{selectedRowCount !== 1 ? "s" : ""}
          </Button>
        )}

        {changeCount > 0 && (
          <>
            <div className="h-4 w-px bg-border" />
            <Button
              variant="success"
              size="xs"
              onClick={onSave}
              isPending={isSaving}
              className="gap-1"
            >
              <SaveIcon className="size-3" />
              Save {changeCount} change{changeCount !== 1 ? "s" : ""}
            </Button>
            <Button variant="ghost" size="xs" onClick={onDiscard} className="gap-1 underline">
              <UndoIcon className="size-3" />
              Discard changes
            </Button>
          </>
        )}
      </div>

      <div className="flex items-center gap-2">
        {executionTimeMs !== null && (
          <span className="flex items-center gap-1 text-xs text-accent">
            <ClockIcon className="size-3" />
            {executionTimeMs}ms
          </span>
        )}

        {rowLimitNotice && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="flex items-center gap-1 text-xs text-warning">
                <TriangleAlertIcon className="size-3" />
                Row limit
              </span>
            </TooltipTrigger>
            <TooltipContent>{rowLimitNotice}</TooltipContent>
          </Tooltip>
        )}

        {/* Pagination */}
        <Button
          variant="ghost"
          size="xs"
          disabled={offset <= 0}
          onClick={() => onOffsetChange(Math.max(0, offset - pageStep))}
          className="size-7 p-0"
        >
          <ChevronLeftIcon className="size-3.5" />
        </Button>
        {/* eslint-disable-next-line @typescript-eslint/no-use-before-define */}
        <LimitOffsetPopover
          totalCount={totalCount}
          rangeStart={rangeStart}
          rangeEnd={rangeEnd}
          pageSize={pageSize}
          offset={offset}
          onPageSizeChange={onPageSizeChange}
          onOffsetChange={onOffsetChange}
        />
        <Button
          variant="ghost"
          size="xs"
          disabled={isLastPage}
          onClick={() => onOffsetChange(offset + pageStep)}
          className="size-7 p-0"
        >
          <ChevronRightIcon className="size-3.5" />
        </Button>

        {/* Export */}
        <ExportDropdown onExport={onExport} onCopy={onCopy} disabled={!hasData} />

        {/* Refresh */}
        <Button
          variant="ghost"
          size="xs"
          onClick={onRefresh}
          disabled={isRefreshing}
          className="size-7 p-0"
        >
          <RefreshCwIcon className={`size-3.5 ${isRefreshing ? "animate-spin" : ""}`} />
        </Button>
      </div>
    </div>
  );
};

// --- Limit / Offset popover ---

type LimitOffsetPopoverProps = {
  totalCount: number | null;
  rangeStart: number;
  rangeEnd: number;
  pageSize: number;
  offset: number;
  onPageSizeChange: (size: number) => void;
  onOffsetChange: (offset: number) => void;
};

const LimitOffsetPopover = ({
  totalCount,
  rangeStart,
  rangeEnd,
  pageSize,
  offset,
  onPageSizeChange,
  onOffsetChange
}: LimitOffsetPopoverProps) => {
  const [open, setOpen] = useState(false);
  const [limitInput, setLimitInput] = useState(String(pageSize));
  const [offsetInput, setOffsetInput] = useState(String(offset));

  const handleOpen = (isOpen: boolean) => {
    if (isOpen) {
      setLimitInput(String(pageSize));
      setOffsetInput(String(offset));
    }
    setOpen(isOpen);
  };

  const limitNum = Number(limitInput);
  const getLimitError = (): string | null => {
    if (limitInput === "" || Number.isNaN(limitNum)) return "Must be a number";
    if (limitNum < 1) return "Minimum is 1";
    if (limitNum > 1000) return "Maximum is 1000";
    return null;
  };
  const limitError = getLimitError();

  const offsetNum = Number(offsetInput);
  const getOffsetError = (): string | null => {
    if (offsetInput === "" || Number.isNaN(offsetNum)) return "Must be a number";
    if (offsetNum < 0) return "Must be 0 or greater";
    return null;
  };
  const offsetError = getOffsetError();

  const applyChanges = () => {
    if (limitError || offsetError) return;
    const newLimit = Math.max(1, Math.min(1000, limitNum || 50));
    const newOffset = Math.max(0, offsetNum || 0);
    onPageSizeChange(newLimit);
    onOffsetChange(newOffset);
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={handleOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="xs" className="text-muted">
          {rangeStart} - {rangeEnd}
          {totalCount === null ? "" : ` of ${totalCount}`}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-3" align="center">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-3">
            <div className="flex flex-col items-center gap-1">
              <span className="text-[10px] font-medium text-accent">Limit</span>
              <input
                type="number"
                value={limitInput}
                onChange={(e) => setLimitInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && applyChanges()}
                className={`h-8 w-16 rounded border bg-transparent text-center text-sm text-foreground outline-none ${
                  limitError
                    ? "border-danger focus:border-danger"
                    : "border-border focus:border-ring"
                }`}
                min={1}
              />
            </div>
            <div className="flex flex-col items-center gap-1">
              <span className="text-[10px] font-medium text-accent">Offset</span>
              <input
                type="number"
                value={offsetInput}
                onChange={(e) => setOffsetInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && applyChanges()}
                className={`h-8 w-16 rounded border bg-transparent text-center text-sm text-foreground outline-none ${
                  offsetError
                    ? "border-danger focus:border-danger"
                    : "border-border focus:border-ring"
                }`}
                min={0}
              />
            </div>
          </div>
          {(limitError || offsetError) && (
            <p className="text-center text-[10px] text-danger">{limitError || offsetError}</p>
          )}
          <Button
            variant="outline"
            size="xs"
            onClick={applyChanges}
            disabled={Boolean(limitError || offsetError)}
            className="w-full"
          >
            Apply
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
};
