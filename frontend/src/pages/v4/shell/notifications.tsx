import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Count } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Media } from "@infisical/cipher/ui/item";
import { List, ListRow } from "@infisical/cipher/ui/list";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverFooter,
  PopoverHeader,
  PopoverTitle
} from "@infisical/cipher/ui/popover";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { Meta } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { useAppShell } from "@infisical/cipher/ui/top-bar";

import type { TUserNotification } from "@app/hooks/api/notifications/types";

import { failed, toast } from "../access/toast";
import { useV4Adapter } from "../data/adapters";
import { useGo } from "../links";
import {
  groupNotifications,
  type NotificationGroup,
  notificationIcon,
  shortTime
} from "./notification-groups";

import styles from "./notifications.module.css";

const PAGE_SIZE = 20;

const inline = { p: "span" } as const;

const plainText = (markdown: string) => markdown.replace(/[*_`~[\]]/g, "");

const toHref = (link?: string | null) => {
  if (!link) return undefined;
  try {
    const { pathname, search, hash } = new URL(link, window.location.origin);
    return `${pathname}${search}${hash}`;
  } catch {
    return undefined;
  }
};

type Filter = "all" | "unread";

const EMPTY_TITLES: Record<Filter, string> = {
  all: "No notifications",
  unread: "No unread notifications"
};

const useNotificationInbox = (orgId: string) => {
  const shell = useV4Adapter("shell");
  const { data, isPending, error, refetch } = shell.useNotifications(orgId);
  const notifications = data ?? [];
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<string>();
  const closedAt = useRef(0);
  return {
    open,
    unread: notifications.filter((notification) => !notification.isRead).length,
    notifications,
    isPending,
    loadFailed: Boolean(error) && !data,
    retry: refetch,
    expanded,
    setExpanded,
    onOpenChange: (next: boolean) => {
      if (!next) {
        closedAt.current = Date.now();
        setExpanded(undefined);
      }
      setOpen(next);
    },
    toggle: () => {
      if (Date.now() - closedAt.current < 250) return;
      setOpen(true);
    }
  };
};

const LoadFailed = ({ retry }: { retry: () => Promise<unknown> }) => {
  const [retrying, setRetrying] = useState(false);
  return (
    <EmptyState
      size="sm"
      icon="alert"
      title="Couldn't load notifications"
      actions={
        <Button
          variant="outline"
          size="sm"
          loading={retrying}
          onClick={() => {
            setRetrying(true);
            retry().finally(() => setRetrying(false));
          }}
        >
          Retry
        </Button>
      }
    />
  );
};

const InboxBody = ({
  orgId,
  notifications,
  isPending,
  loadFailed,
  retry,
  expanded,
  setExpanded,
  onClose
}: {
  orgId: string;
  notifications: TUserNotification[];
  isPending: boolean;
  loadFailed: boolean;
  retry: () => Promise<unknown>;
  expanded: string | undefined;
  setExpanded: (key: string | undefined) => void;
  onClose: () => void;
}) => {
  const shell = useV4Adapter("shell");
  const go = useGo();
  const markAll = shell.useMarkAllNotificationsRead();
  const markRead = shell.useMarkNotificationsRead();
  const remove = shell.useDeleteNotifications();
  const clearAll = shell.useDeleteAllNotifications();
  const [shownCount, setShownCount] = useState(PAGE_SIZE);
  const [filter, setFilter] = useState<Filter>("all");
  const [confirmClear, setConfirmClear] = useState(false);

  const groups = groupNotifications(notifications);
  const unread = notifications.filter((notification) => !notification.isRead).length;
  const visible =
    filter === "unread"
      ? groups.filter((group) => group.unread > 0 || group.key === expanded)
      : groups;
  const shown = visible.slice(0, shownCount);

  const focusAfterShowMore = useRef<{ content: Element | null; index: number }>(undefined);
  useEffect(() => {
    const pending = focusAfterShowMore.current;
    focusAfterShowMore.current = undefined;
    pending?.content
      ?.querySelectorAll<HTMLElement>("[data-list-row] [data-list-target]")
      [pending.index]?.focus();
  }, [shownCount]);

  const showMore = (event: MouseEvent<HTMLButtonElement>) => {
    const next = shownCount + PAGE_SIZE;
    if (next >= visible.length)
      focusAfterShowMore.current = {
        content: event.currentTarget.closest(`.${styles.inbox}`),
        index: shownCount
      };
    setShownCount(next);
  };

  const readGroup = (group: NotificationGroup) => {
    const notificationIds = group.items
      .filter((notification) => !notification.isRead)
      .map((notification) => notification.id);
    if (!notificationIds.length) return;
    markRead
      .mutateAsync({ orgId, notificationIds })
      .catch((error) => failed("Failed to mark notifications as read", error));
  };

  const deleteGroup = (group: NotificationGroup) =>
    remove
      .mutateAsync({ orgId, notificationIds: group.items.map((notification) => notification.id) })
      .then(() =>
        toast({
          tone: "ok",
          title:
            group.items.length > 1
              ? `Deleted ${group.items.length} notifications`
              : "Notification deleted"
        })
      )
      .catch((error) => failed("Failed to delete notifications", error));

  const openGroup = (event: MouseEvent, group: NotificationGroup, href?: string) => {
    readGroup(group);
    if (!href) {
      setExpanded(expanded === group.key ? undefined : group.key);
      return;
    }
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    event.preventDefault();
    onClose();
    go(href);
  };

  const row = (group: NotificationGroup) => {
    const { latest, items } = group;
    const href = toHref(latest.link);
    return (
      <ListRow
        key={group.key}
        value={group.key}
        label={plainText(latest.title)}
        href={href}
        onClick={(event) => openGroup(event, group, href)}
        media={<Media size="sm" icon={notificationIcon(latest.type)} tone={group.tone} />}
        unread={group.unread > 0}
        title={<ReactMarkdown components={inline}>{latest.title}</ReactMarkdown>}
        badge={
          items.length > 1 && (
            <Count tone="neutral" aria-label={`${items.length} times`}>
              {`×${items.length > 99 ? "99+" : items.length}`}
            </Count>
          )
        }
        description={
          latest.body && (
            <span className={styles.body} data-expanded={expanded === group.key || undefined}>
              <ReactMarkdown components={inline}>{latest.body}</ReactMarkdown>
            </span>
          )
        }
        meta={
          <span className={styles.meta}>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  icon="more"
                  iconOnly
                  className={styles.rowMenu}
                >
                  Notification actions
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {group.unread > 0 && (
                  <DropdownMenuItem onSelect={() => readGroup(group)}>
                    <Icon name="check" />
                    Mark as read
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem variant="destructive" onSelect={() => deleteGroup(group)}>
                  <Icon name="trash" />
                  {items.length > 1 ? `Delete all ${items.length}` : "Delete"}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <time dateTime={latest.createdAt} title={new Date(latest.createdAt).toLocaleString()}>
              {shortTime(latest.createdAt)}
            </time>
          </span>
        }
      />
    );
  };

  const markAllButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      icon="check-check"
      iconOnly
      loading={markAll.isPending}
      disabledReason={unread ? undefined : "No unread notifications"}
      onClick={() =>
        markAll
          .mutateAsync({ orgId })
          .catch((error) => failed("Failed to mark notifications as read", error))
      }
    >
      Mark all as read
    </Button>
  );

  return (
    <PopoverContent
      size="feed"
      className={styles.inbox}
      align="end"
      side="bottom"
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        const key = (event.target as HTMLElement)
          .closest("[data-list-row]")
          ?.getAttribute("data-list-row");
        const group = shown.find((entry) => entry.key === key);
        if (group && toHref(group.latest.link)) readGroup(group);
      }}
    >
      <PopoverHeader
        action={
          unread ? <Tooltip content="Mark all as read">{markAllButton}</Tooltip> : markAllButton
        }
        tabs={
          groups.length > 0 && (
            <Tabs
              className={styles.filters}
              label="Filter notifications"
              value={filter}
              onChange={(value) => {
                setFilter(value as Filter);
                setShownCount(PAGE_SIZE);
              }}
              tabs={[
                { value: "all", label: "All" },
                { value: "unread", label: "Unread", count: unread || undefined }
              ]}
            />
          )
        }
      >
        <div className={styles.title}>
          <PopoverTitle className={styles.heading}>Notifications</PopoverTitle>
          {notifications.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" icon="more" iconOnly>
                  More actions
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuItem
                  variant="destructive"
                  disabledReason={
                    notifications.some((notification) => notification.isRead)
                      ? undefined
                      : "Nothing has been read yet"
                  }
                  onSelect={() => setConfirmClear(true)}
                >
                  <Icon name="trash" />
                  Clear read
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </PopoverHeader>
      {loadFailed && <LoadFailed retry={retry} />}
      {!loadFailed &&
        (!isPending && !visible.length ? (
          <EmptyState size="sm" icon="bell" title={EMPTY_TITLES[filter]} />
        ) : (
          <List label="Notifications" variant="bare" inset loading={isPending}>
            {shown.map(row)}
          </List>
        ))}
      {visible.length > shownCount && (
        <PopoverFooter className={styles.footer}>
          <Meta mono={false}>
            {`Showing ${shownCount.toLocaleString()} of ${visible.length.toLocaleString()}`}
          </Meta>
          <Button variant="link" underline="hover" className={styles.showMore} onClick={showMore}>
            Show more
          </Button>
        </PopoverFooter>
      )}
      <AlertDialog open={confirmClear} onOpenChange={setConfirmClear}>
        <AlertDialogContent tone="danger" pending={clearAll.isPending}>
          <AlertDialogHeader>
            <AlertDialogTitle>Clear read notifications?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes your read notifications for this organization. This can&apos;t be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              loading={clearAll.isPending}
              onClick={async (event) => {
                event.preventDefault();
                try {
                  await clearAll.mutateAsync({ orgId });
                  setConfirmClear(false);
                  toast({ tone: "ok", title: "Read notifications cleared" });
                } catch (error) {
                  failed("Failed to clear notifications", error);
                }
              }}
            >
              Clear
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PopoverContent>
  );
};

export type NotificationTrigger = { unread: number; onClick: () => void };

export const NotificationTray = ({
  orgId,
  children
}: {
  orgId: string;
  children: (trigger: NotificationTrigger) => ReactNode;
}) => {
  const inbox = useNotificationInbox(orgId);
  const shell = useAppShell();
  const narrow = Boolean(shell?.narrow);
  const setNavigationOpen = shell?.setNavigationOpen;
  useEffect(() => {
    if (narrow && inbox.open) setNavigationOpen?.(false);
  }, [narrow, inbox.open, setNavigationOpen]);
  return (
    <Popover open={inbox.open} onOpenChange={inbox.onOpenChange}>
      <PopoverAnchor asChild>
        {children({ unread: inbox.unread, onClick: inbox.toggle })}
      </PopoverAnchor>
      <InboxBody
        orgId={orgId}
        notifications={inbox.notifications}
        isPending={inbox.isPending}
        loadFailed={inbox.loadFailed}
        retry={inbox.retry}
        expanded={inbox.expanded}
        setExpanded={inbox.setExpanded}
        onClose={() => inbox.onOpenChange(false)}
      />
    </Popover>
  );
};
