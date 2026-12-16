import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, CopyIcon, FolderIcon, HomeIcon, SlashIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Breadcrumb,
  BreadcrumbEllipsis,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbSeparator,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton
} from "@app/components/v3";
import { copyToClipboard } from "@app/helpers/clipboard";

import { useOverviewTelemetry } from "../../OverviewTelemetry";

type Props = {
  secretPath?: string;
};

type Measurements = {
  containerWidth: number;
  segmentWidths: number[];
  ellipsisWidth: number;
  rootWidth: number;
  separatorWidth: number;
};

const breadcrumbLinkClassName =
  "-my-1 inline-flex min-h-7 items-center rounded px-1.5 hover:bg-foreground/10 hover:no-underline";

export function FolderBreadcrumb({ secretPath = "" }: Props) {
  const telemetry = useOverviewTelemetry();
  const containerRef = useRef<HTMLDivElement>(null);
  const measureContainerRef = useRef<HTMLDivElement>(null);

  const [measurements, setMeasurements] = useState<Measurements>({
    containerWidth: 0,
    segmentWidths: [],
    ellipsisWidth: 0,
    rootWidth: 0,
    separatorWidth: 0
  });

  const folderPaths = useMemo(() => (secretPath || "").split("/").filter(Boolean), [secretPath]);

  const getCrumbPath = useCallback(
    (index: number) => `/${secretPath.split("/").filter(Boolean).slice(0, index).join("/")}`,
    [secretPath]
  );

  // The crumb is a real link, so the browser owns the navigation and preserves the other search
  // parameters through the route transition.
  // Measure all elements and track container width
  const measureElements = useCallback(() => {
    const container = containerRef.current;
    const measureContainer = measureContainerRef.current;
    if (!container || !measureContainer) return;

    const containerWidth = container.getBoundingClientRect().width;
    const root = measureContainer.querySelector("[data-measure='root']");
    const separator = measureContainer.querySelector("[data-measure='separator']");
    const ellipsis = measureContainer.querySelector("[data-measure='ellipsis']");
    const segments = measureContainer.querySelectorAll("[data-measure='segment']");

    const segmentWidths = Array.from(segments).map((el) => el.getBoundingClientRect().width);

    setMeasurements((prev) => {
      // Only update if values changed to prevent unnecessary re-renders
      const newMeasurements = {
        containerWidth,
        segmentWidths,
        ellipsisWidth: ellipsis?.getBoundingClientRect().width ?? 0,
        rootWidth: root?.getBoundingClientRect().width ?? 0,
        separatorWidth: separator?.getBoundingClientRect().width ?? 0
      };

      if (
        prev.containerWidth === newMeasurements.containerWidth &&
        prev.ellipsisWidth === newMeasurements.ellipsisWidth &&
        prev.rootWidth === newMeasurements.rootWidth &&
        prev.separatorWidth === newMeasurements.separatorWidth &&
        prev.segmentWidths.length === newMeasurements.segmentWidths.length &&
        prev.segmentWidths.every((w, i) => w === newMeasurements.segmentWidths[i])
      ) {
        return prev;
      }

      return newMeasurements;
    });
  }, []);

  // Initial measurement and re-measure on path change
  useEffect(() => {
    measureElements();
    document.fonts.ready.then(measureElements).catch(() => {});
  }, [measureElements, folderPaths]);

  // Track container width with ResizeObserver
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return () => {};

    // The observer entry carries the new width; re-measuring here would force a layout of the
    // whole page on every resize frame
    const observer = new ResizeObserver(([entry]) => {
      const containerWidth = entry.borderBoxSize[0].inlineSize;
      setMeasurements((prev) =>
        prev.containerWidth === containerWidth ? prev : { ...prev, containerWidth }
      );
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);

  // Calculate visible segments based on actual measurements
  const { startCount, endCount, needsEllipsis } = useMemo(() => {
    const { containerWidth, segmentWidths, ellipsisWidth, rootWidth, separatorWidth } =
      measurements;

    // Before measurements are ready, show minimal state to prevent overflow
    if (segmentWidths.length === 0 || containerWidth === 0) {
      return { startCount: 1, endCount: 1, needsEllipsis: folderPaths.length > 2 };
    }

    // Gap between items: gap-1.5 (6px) on mobile, sm:gap-3 (12px) on larger screens
    // We use 12px as a safe default since we can't easily detect breakpoint
    const GAP = 12;

    const itemSpacing = separatorWidth + GAP * 2;
    const totalSegmentWidth =
      segmentWidths.reduce((sum, width) => sum + width, 0) +
      Math.max(segmentWidths.length - 1, 0) * itemSpacing;
    const availableWidth = containerWidth - rootWidth - GAP;

    // If everything fits, show all
    if (totalSegmentWidth <= availableWidth) {
      return { startCount: folderPaths.length, endCount: 0, needsEllipsis: false };
    }

    // Need to collapse - prioritize showing the last segment
    const lastSegmentFullWidth = segmentWidths[segmentWidths.length - 1] + itemSpacing;
    const firstSegmentFullWidth = segmentWidths[0] + itemSpacing;

    // Minimum: just ellipsis + last segment
    const minWidth = ellipsisWidth + lastSegmentFullWidth;

    // If we can't even fit ellipsis + last, just show what we can
    if (minWidth > availableWidth) {
      return { startCount: 0, endCount: 1, needsEllipsis: true };
    }

    // Check if we can fit first + ellipsis + last
    const withFirstWidth = minWidth + firstSegmentFullWidth;
    let start = withFirstWidth <= availableWidth ? 1 : 0;
    let end = 1;
    let usedWidth = start === 1 ? withFirstWidth : minWidth;

    // Greedily add segments from end first (more relevant), then start
    let addedFromEnd = true;
    while (usedWidth < availableWidth && start + end < folderPaths.length) {
      if (addedFromEnd && end < folderPaths.length - start) {
        const nextEndIdx = folderPaths.length - end - 1;
        const nextWidth = segmentWidths[nextEndIdx] + separatorWidth + GAP * 2;
        if (usedWidth + nextWidth <= availableWidth) {
          end += 1;
          usedWidth += nextWidth;
        } else {
          break;
        }
      } else if (start < folderPaths.length - end) {
        const nextWidth = segmentWidths[start] + separatorWidth + GAP * 2;
        if (usedWidth + nextWidth <= availableWidth) {
          start += 1;
          usedWidth += nextWidth;
        } else {
          break;
        }
      } else {
        break;
      }
      addedFromEnd = !addedFromEnd;
    }

    const needsCollapse = start + end < folderPaths.length;
    return {
      startCount: start,
      endCount: needsCollapse ? end : 0,
      needsEllipsis: needsCollapse
    };
  }, [measurements, folderPaths.length]);

  // Derive visible segments
  const startSegments = needsEllipsis ? folderPaths.slice(0, startCount) : folderPaths;
  const endSegments = needsEllipsis && endCount > 0 ? folderPaths.slice(-endCount) : [];
  const hiddenSegments = needsEllipsis
    ? folderPaths.slice(startCount, endCount > 0 ? folderPaths.length - endCount : undefined)
    : [];

  // Canonical secret path (matches onFolderCrumbClick's "/"-prefixed format)
  const fullPath = `/${folderPaths.join("/")}`;

  const handleCopyPath = useCallback(async () => {
    const flow = {
      action: "copy" as const,
      resourceType: "folder" as const,
      source: "breadcrumb" as const,
      destination: "clipboard" as const
    };
    const attempt = telemetry.startFlow(flow);
    try {
      await copyToClipboard(fullPath);
      attempt.flow({ ...flow, phase: "clipboard-written" });
      createNotification({ type: "success", text: "Folder path copied to clipboard" });
    } catch {
      attempt.flow({ ...flow, phase: "failed" });
      createNotification({ type: "error", text: "Failed to copy folder path to clipboard" });
    }
  }, [fullPath, telemetry]);

  const renderCurrentFolder = (path: string) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          aria-current="page"
          aria-label={`Open actions for ${path}`}
          title={path}
          className={`${breadcrumbLinkClassName} max-w-full min-w-0 shrink gap-1 text-sm font-normal focus-visible:ring-inset`}
        >
          <span className="truncate">{path}</span>
          <ChevronDownIcon className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={handleCopyPath}>
          <CopyIcon />
          Copy path
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div
      ref={containerRef}
      className="relative flex min-w-0 flex-1 items-center gap-1 overflow-hidden"
    >
      {/* Hidden measurement container */}
      <div
        ref={measureContainerRef}
        className="pointer-events-none invisible absolute flex items-center gap-1.5 whitespace-nowrap sm:gap-3"
        aria-hidden="true"
      >
        <span data-measure="root" className="inline-flex items-center gap-1.5 text-sm">
          <span className="inline-flex min-h-7 max-w-48 items-center pr-1.5 pl-3">
            <HomeIcon className="size-4" />
          </span>
          <span className="inline-flex items-center text-muted [&>svg]:size-3">
            <SlashIcon className="size-3 -rotate-12" />
          </span>
        </span>
        <span data-measure="separator" className="inline-flex items-center">
          <SlashIcon className="size-3 -rotate-12" />
        </span>
        {folderPaths.map((path, index) => (
          <span
            key={`measure-${path}-${index + 1}`}
            data-measure="segment"
            className={`inline-flex items-center px-1.5 text-sm ${
              index === folderPaths.length - 1 ? "gap-1" : ""
            }`}
          >
            {path}
            {index === folderPaths.length - 1 && <ChevronDownIcon className="size-3.5" />}
          </span>
        ))}
        <span data-measure="ellipsis" className="inline-flex size-6 items-center justify-center">
          <BreadcrumbEllipsis className="size-6" />
        </span>
      </div>

      <Breadcrumb className="min-w-0">
        <BreadcrumbList className="flex-nowrap">
          {/* Root folder */}
          <BreadcrumbItem>
            <BreadcrumbLink
              asChild
              className="inline-flex min-h-7 max-w-48 items-center pr-1.5 pl-3 hover:no-underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <Link
                onClick={() =>
                  telemetry.interaction({
                    action: "folder-navigation",
                    source: "breadcrumb",
                    resourceType: "folder"
                  })
                }
                from="/organizations/$orgId/projects/secret-management/$projectId/overview"
                to="."
                search={(prev) => ({ ...prev, secretPath: getCrumbPath(0) })}
                aria-label="Root folder"
                title="/"
              >
                <HomeIcon className="size-4 shrink-0 text-accent" aria-hidden="true" />
              </Link>
            </BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbSeparator>
            <SlashIcon className="size-3 -rotate-12" />
          </BreadcrumbSeparator>

          {/* Start segments */}
          {startSegments.map((path, index) => (
            <React.Fragment key={`start-${path}-${index + 1}`}>
              {index > 0 && (
                <BreadcrumbSeparator>
                  <SlashIcon className="size-3 -rotate-12" />
                </BreadcrumbSeparator>
              )}
              {!needsEllipsis && index === startSegments.length - 1 ? (
                <BreadcrumbItem className="min-w-0">{renderCurrentFolder(path)}</BreadcrumbItem>
              ) : (
                <BreadcrumbItem>
                  <BreadcrumbLink
                    asChild
                    title={path}
                    className={`${breadcrumbLinkClassName} truncate`}
                  >
                    <Link
                      onClick={() =>
                        telemetry.interaction({
                          action: "folder-navigation",
                          source: "breadcrumb",
                          resourceType: "folder"
                        })
                      }
                      from="/organizations/$orgId/projects/secret-management/$projectId/overview"
                      to="."
                      search={(prev) => ({ ...prev, secretPath: getCrumbPath(index + 1) })}
                    >
                      {path}
                    </Link>
                  </BreadcrumbLink>
                </BreadcrumbItem>
              )}
            </React.Fragment>
          ))}

          {/* Ellipsis dropdown for hidden segments */}
          {needsEllipsis && hiddenSegments.length > 0 && (
            <>
              {startSegments.length > 0 && (
                <BreadcrumbSeparator>
                  <SlashIcon className="size-3 -rotate-12" />
                </BreadcrumbSeparator>
              )}
              <BreadcrumbItem>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton aria-label="Show hidden folders" variant="ghost-muted" size="xs">
                      <BreadcrumbEllipsis className="size-6" />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent className="relative max-w-[300px] pl-3" align="start">
                    <div className="absolute top-3 bottom-[23px] left-[8px] w-px bg-muted/50" />
                    {hiddenSegments.map((segment, idx) => {
                      const originalIndex = startCount + idx;
                      return (
                        <DropdownMenuItem
                          asChild
                          key={`hidden-${originalIndex}`}
                          className="text-accent hover:text-foreground"
                          title={segment}
                        >
                          <Link
                            onClick={() =>
                              telemetry.interaction({
                                action: "folder-navigation",
                                source: "breadcrumb",
                                resourceType: "folder"
                              })
                            }
                            from="/organizations/$orgId/projects/secret-management/$projectId/overview"
                            to="."
                            search={(prev) => ({
                              ...prev,
                              secretPath: getCrumbPath(originalIndex + 1)
                            })}
                          >
                            <div className="absolute top-1/2 -left-[3px] h-px w-2 bg-muted/50 transition-colors" />

                            <FolderIcon className="text-folder" />
                            <span className="truncate">{segment}</span>
                          </Link>
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>
              </BreadcrumbItem>
            </>
          )}

          {/* End segments */}
          {endSegments.map((path, index) => {
            const originalIndex = folderPaths.length - endCount + index;
            const isLast = index === endSegments.length - 1;
            return (
              <React.Fragment key={`end-${originalIndex}`}>
                {(index > 0 || startSegments.length > 0 || hiddenSegments.length > 0) && (
                  <BreadcrumbSeparator>
                    <SlashIcon className="size-3 -rotate-12" />
                  </BreadcrumbSeparator>
                )}
                {isLast ? (
                  <BreadcrumbItem className="min-w-0">{renderCurrentFolder(path)}</BreadcrumbItem>
                ) : (
                  <BreadcrumbItem>
                    <BreadcrumbLink
                      asChild
                      title={path}
                      className={`${breadcrumbLinkClassName} truncate`}
                    >
                      <Link
                        onClick={() =>
                          telemetry.interaction({
                            action: "folder-navigation",
                            source: "breadcrumb",
                            resourceType: "folder"
                          })
                        }
                        from="/organizations/$orgId/projects/secret-management/$projectId/overview"
                        to="."
                        search={(prev) => ({
                          ...prev,
                          secretPath: getCrumbPath(originalIndex + 1)
                        })}
                      >
                        {path}
                      </Link>
                    </BreadcrumbLink>
                  </BreadcrumbItem>
                )}
              </React.Fragment>
            );
          })}
        </BreadcrumbList>
      </Breadcrumb>
    </div>
  );
}
