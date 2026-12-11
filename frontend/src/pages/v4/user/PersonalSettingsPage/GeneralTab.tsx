import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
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
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { SettingsCard, useAutosave } from "@infisical/cipher/ui/settings-card";
import { toast } from "@infisical/cipher/ui/sonner";
import { Meta } from "@infisical/cipher/ui/text";
import { Tooltip } from "@infisical/cipher/ui/tooltip";
import { useNavigate, useRouteContext } from "@tanstack/react-router";
import { LogOut } from "lucide-react";
import { z } from "zod";

import type { TokenVersion } from "@app/hooks/api/users/types";
import { timeAgo } from "@app/lib/fn/date";
import { formatSessionUserAgent } from "@app/lib/fn/string";

import { failed } from "../../access/toast";
import { copyText } from "../../clipboard";
import { usePageSize } from "../../components/use-page-size";
import { usePersonalSettings } from "../../data/personal/contract";
import { orgHref, v4Path } from "../../links";
import { resolveV4Href } from "../../resolveV4Href";
import { useSwitchToClassic } from "../../shell/switch-to-classic";

const SESSION_PAGE_SIZES = [10, 20, 50];

const nameSchema = z.string().trim().min(1, "Enter your name.");

const fullDate = (date: Date) =>
  date.toLocaleString(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });

const useSignedOutHref = () => {
  const { v4Mode } = useRouteContext({ from: "/v4/personal-settings" });
  return v4Mode === "demo" ? orgHref("demo", "/projects") : resolveV4Href(v4Path("/login"), v4Mode);
};

const Profile = () => {
  const personal = usePersonalSettings();
  const { data: user } = personal.useUser();
  const rename = personal.useRenameUser();
  const savedName = [user?.firstName, user?.lastName].filter(Boolean).join(" ");
  const [error, setError] = useState<string>();
  const { value, edit, save, reset, status, pending } = useAutosave({
    value: savedName,
    errorMessage: "Couldn't update your name. Try again.",
    onSave: async (newName) => {
      await rename.mutateAsync({ newName });
      toast.success("Name updated");
    }
  });

  const commit = () => {
    const parsed = nameSchema.safeParse(value);
    if (!parsed.success) {
      setError(parsed.error.issues[0].message);
      return;
    }
    if (parsed.data === savedName) {
      reset();
      return;
    }
    save(parsed.data);
  };

  return (
    <SettingsCard title="Profile" loading={!user} saveStatus={status}>
      <Field label="Name" error={error}>
        <Input
          value={value}
          invalid={Boolean(error)}
          disabled={pending}
          autoComplete="name"
          onChange={(event) => {
            edit(event.target.value);
            setError(undefined);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commit();
            }
            if (event.key === "Escape") {
              reset();
              setError(undefined);
            }
          }}
        />
      </Field>
    </SettingsCard>
  );
};

const LastAccessed = ({ lastUsed, createdAt }: { lastUsed: Date; createdAt: Date }) => (
  <Stack gap={0}>
    <Tooltip content={fullDate(lastUsed)}>
      <time dateTime={lastUsed.toISOString()} className="w-fit cursor-help">
        {timeAgo(lastUsed, new Date())}
      </time>
    </Tooltip>
    <Tooltip content={fullDate(createdAt)}>
      <Meta mono={false} className="w-fit cursor-help">
        Created {timeAgo(createdAt, new Date())}
      </Meta>
    </Tooltip>
  </Stack>
);

const Sessions = () => {
  const navigate = useNavigate();
  const personal = usePersonalSettings();
  const signedOutHref = useSignedOutHref();
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize("userSessionsTable", 10);
  const { data, isPending, error, refetch } = personal.useSessions({
    offset: (page - 1) * perPage,
    limit: perPage
  });
  const sessions = data?.sessions ?? [];
  const total = data?.totalCount ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / perPage));
  if (page > pageCount && !isPending) setPage(pageCount);
  const revokeSession = personal.useRevokeSession();
  const revokeAll = personal.useRevokeAllSessions();
  const [revoking, setRevoking] = useState<TokenVersion | null>(null);
  const [revokingAll, setRevokingAll] = useState(false);
  const [pending, setPending] = useState(false);

  const columns: DataTableColumn<TokenVersion>[] = [
    {
      id: "ip",
      header: "IP address",
      primary: true,
      grow: true,
      text: (row) => row.ip || "Unknown IP"
    },
    {
      id: "device",
      header: "Device",
      width: 220,
      render: (row) => {
        const { os, browser } = formatSessionUserAgent(row.userAgent);
        return (
          <Stack gap={0}>
            <span>{os || "Unknown operating system"}</span>
            <Meta mono={false}>{browser || "Unknown browser"}</Meta>
          </Stack>
        );
      }
    },
    {
      id: "lastUsed",
      header: "Last accessed",
      width: 200,
      render: (row) => (
        <LastAccessed lastUsed={new Date(row.lastUsed)} createdAt={new Date(row.createdAt)} />
      )
    }
  ];

  const signOutSession = async () => {
    if (!revoking) return;
    setPending(true);
    try {
      await revokeSession.mutateAsync(revoking.id);
      toast.success("Session signed out");
      setRevoking(null);
    } catch (cause) {
      failed("Failed to sign out session", cause);
    } finally {
      setPending(false);
    }
  };

  const signOutEverywhere = async () => {
    setPending(true);
    try {
      await revokeAll.mutateAsync();
      setRevokingAll(false);
      personal.endSession();
      navigate({ href: signedOutHref });
    } catch (cause) {
      failed("Failed to sign out everywhere", cause);
    } finally {
      setPending(false);
    }
  };

  const revokingBrowser = revoking ? formatSessionUserAgent(revoking.userAgent).browser : "";

  let body = (
    <DataTable
      label="Sessions"
      rows={sessions}
      columns={columns}
      loading={isPending}
      loadingRows={3}
      getRowId={(row) => row.id}
      rowLabel={(row) => row.ip || row.id}
      rowHeight={64}
      rowActions={{
        inline: [{ label: "Sign out", icon: LogOut, onSelect: (row) => setRevoking(row) }],
        renderMenu: (row) => (
          <DropdownMenuItem
            onSelect={async () => {
              if (await copyText(row.id)) toast.success("Copied session ID");
            }}
          >
            <Icon name="copy" />
            Copy session ID
          </DropdownMenuItem>
        )
      }}
      pagination={
        total > 0 ? (
          <Pagination
            variant="compact"
            page={page}
            pageCount={pageCount}
            total={total}
            pageSize={perPage}
            pageSizeOptions={SESSION_PAGE_SIZES}
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPerPage(size);
              setPage(1);
            }}
          />
        ) : undefined
      }
    />
  );
  if (error)
    body = (
      <Alert
        tone="bad"
        title="Sessions could not be loaded"
        actions={
          <Button variant="outline" size="sm" onClick={() => refetch()}>
            Retry
          </Button>
        }
      >
        Check your connection and try again.
      </Alert>
    );
  else if (!isPending && total === 0)
    body = <EmptyState size="sm" media="bare" icon="monitor" title="No active sessions" />;

  return (
    <>
      <SettingsCard
        flush
        title="Sessions"
        description="Browser and CLI sessions with access to your account."
        action={
          <Button variant="outline" size="xs" onClick={() => setRevokingAll(true)}>
            Sign out everywhere
          </Button>
        }
      >
        {body}
      </SettingsCard>
      <AlertDialog open={Boolean(revoking)} onOpenChange={(open) => !open && setRevoking(null)}>
        <AlertDialogContent pending={pending}>
          <AlertDialogHeader>
            <AlertDialogTitle>Sign out this session?</AlertDialogTitle>
            <AlertDialogDescription>
              The {revokingBrowser || "unknown browser"} session from{" "}
              {revoking?.ip || "an unknown IP"} will lose access to your account.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                signOutSession();
              }}
            >
              Sign out
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={revokingAll} onOpenChange={setRevokingAll}>
        <AlertDialogContent pending={pending}>
          <AlertDialogHeader>
            <AlertDialogTitle>Sign out everywhere?</AlertDialogTitle>
            <AlertDialogDescription>
              This signs your account out of every browser and CLI, including this session.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                signOutEverywhere();
              }}
            >
              Sign out everywhere
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

const OrgList = ({ orgs }: { orgs: { id: string; name: string }[] }) => (
  <ul className="list-disc pl-5">
    {orgs.map((org) => (
      <li key={org.id} className="font-medium text-foreground">
        {org.name}
      </li>
    ))}
  </ul>
);

const DeleteAccount = () => {
  const navigate = useNavigate();
  const personal = usePersonalSettings();
  const signedOutHref = useSignedOutHref();
  const deleteMe = personal.useDeleteMe();
  const eligibility = personal.useDeletionEligibility();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);

  const lastMemberOrgs = eligibility.data?.lastMemberOrganizations ?? [];
  const lastAdminOrgs = eligibility.data?.lastAdminOrganizations ?? [];
  const deletesOrgs = lastMemberOrgs.length > 0;
  const isBlocked = eligibility.data ? !eligibility.data.canDelete : false;

  const openDialog = async () => {
    const { isSuccess } = await eligibility.refetch();
    if (isSuccess) {
      setOpen(true);
      return;
    }
    toast.error("Couldn't check whether your account can be deleted. Try again.");
  };

  const deleteAccount = async () => {
    setPending(true);
    try {
      await deleteMe.mutateAsync({
        lastMemberOrganizationIds: lastMemberOrgs.map((org) => org.id)
      });
      toast.success("Account deleted");
      setOpen(false);
      navigate({ href: signedOutHref });
    } catch (cause) {
      failed("Failed to delete account", cause);
      await eligibility.refetch();
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <SettingsCard
        tone="danger"
        title="Delete account"
        description="Permanently delete your account and revoke its access to Infisical. Organizations where you are the last member are deleted with it."
        hint="This cannot be undone."
        actions={
          <Button
            variant="destructive"
            size="sm"
            icon="trash"
            loading={eligibility.isFetching && !open}
            onClick={openDialog}
          >
            Delete account
          </Button>
        }
      />
      <AlertDialog open={open && isBlocked} onOpenChange={setOpen}>
        <AlertDialogContent icon="alert">
          <AlertDialogHeader>
            <AlertDialogTitle>You can&apos;t delete your account yet</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-2">
                {eligibility.data?.isOnlyServerAdmin && (
                  <p>
                    You are the only server admin on this instance. Promote another user to server
                    admin first.
                  </p>
                )}
                {lastAdminOrgs.length > 0 && (
                  <>
                    <p>
                      You are the only admin of these organizations. Promote another member to admin
                      in each one first, so the organization keeps someone who can manage it.
                    </p>
                    <OrgList orgs={lastAdminOrgs} />
                  </>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Close</AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        key={lastMemberOrgs
          .map((org) => org.id)
          .sort()
          .join(",")}
        open={open && !isBlocked}
        onOpenChange={setOpen}
      >
        <AlertDialogContent
          tone="danger"
          confirmText="delete"
          pending={pending || eligibility.isFetching}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Delete your account?</AlertDialogTitle>
            {deletesOrgs ? (
              <AlertDialogDescription asChild>
                <div className="flex flex-col gap-2">
                  <p>
                    You are the last member of these organizations, so deleting your account also
                    permanently deletes them and all of their data. Any subscriptions they have are
                    canceled immediately, and any remaining prepaid commitment is forfeited without
                    a refund.
                  </p>
                  <OrgList orgs={lastMemberOrgs} />
                  <p>This cannot be undone.</p>
                </div>
              </AlertDialogDescription>
            ) : (
              <AlertDialogDescription>
                Your account will permanently lose access to Infisical. This cannot be undone.
              </AlertDialogDescription>
            )}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={(event) => {
                event.preventDefault();
                deleteAccount();
              }}
            >
              {deletesOrgs ? "Delete account and organizations" : "Delete account"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

const ClassicUi = () => {
  const switchToClassic = useSwitchToClassic();
  return (
    <SettingsCard
      title="Classic UI"
      description="Applies to this browser. Switch back anytime from Personal settings."
      action={
        <Button
          variant="outline"
          size="xs"
          onClick={() => switchToClassic("/personal-settings", "settings-card")}
        >
          Switch to classic UI
        </Button>
      }
    />
  );
};

export const GeneralTab = () => {
  const { v4Mode } = useRouteContext({ from: "/v4/personal-settings" });
  return (
    <Stack gap={24}>
      <Profile />
      <Sessions />
      {v4Mode === "live" && <ClassicUi />}
      <DeleteAccount />
    </Stack>
  );
};
