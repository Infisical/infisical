import { useState } from "react";
import {
  BotIcon,
  ChevronDownIcon,
  ClockIcon,
  CornerDownRightIcon,
  CornerLeftUpIcon,
  FolderIcon,
  FolderTreeIcon,
  LockIcon,
  ShieldAlertIcon
} from "lucide-react";

import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuTrigger,
  Input,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import {
  formatExpirationTime,
  formatExpiryFull,
  grantStateOf,
  isRootFolderPath,
  isValidTemporaryRange,
  subfolderToggleLabelOf,
  TFolderAccessActor
} from "@app/helpers/folderAccess";
import { SecretFolderRole, TFolderAccess } from "@app/hooks/api/folderAccess";

import {
  DEFAULT_TEMPORARY_RANGE,
  FOLDER_ROLE_TIER_LABELS,
  TEMPORARY_RANGE_PRESETS
} from "./folder-access.const";
import { TierDropdown } from "./TierDropdown";

const ROW_CLASS_NAME = "flex items-center gap-3 py-3";

const recursiveNoteOf = (folderPath: string) =>
  `The selected tier applies to ${folderPath} and all of its subfolders.`;

const remainingTimeOf = (grant: TFolderAccess | null) =>
  grant?.isTemporary && grant.temporaryAccessEndTime
    ? formatExpirationTime(grant.temporaryAccessEndTime, Date.now())
    : null;

type TRemainingTime = NonNullable<ReturnType<typeof remainingTimeOf>>;

const expiryNoteOf = (remainingTime: TRemainingTime) =>
  `${remainingTime.isExpired ? "expired" : "expires"} on ${formatExpiryFull(remainingTime.expiresAt)}`;

type TRowNote = {
  key: string;
  icon: React.ReactNode;
  text: string;
  tone?: "muted" | "warning" | "danger";
  tooltip?: React.ReactNode;
};

const NOTE_TONE_CLASS_NAMES = {
  muted: "text-muted",
  warning: "text-warning",
  danger: "text-danger"
};

const expiryNoteFor = (remainingTime: TRemainingTime | null): TRowNote[] => {
  if (!remainingTime) return [];
  return [
    {
      key: "expiry",
      icon: <ClockIcon />,
      text: remainingTime.isExpired ? "Expired" : `${remainingTime.value} left`,
      tone: remainingTime.isExpired ? "danger" : "muted",
      tooltip: `Access ${expiryNoteOf(remainingTime)}`
    }
  ];
};

// notes sit on the control's own line so every row keeps a single-line height; narrow screens keep
// only the icon and the tooltip carries the detail
const RowNote = ({ icon, text, tone = "muted", tooltip }: Omit<TRowNote, "key">) => {
  const content = (
    <span
      className={`flex items-center gap-1 text-xs whitespace-nowrap ${NOTE_TONE_CLASS_NAMES[tone]} [&>svg]:size-3.5 [&>svg]:shrink-0`}
    >
      {icon}
      <span className="hidden max-w-48 truncate sm:inline">{text}</span>
    </span>
  );
  if (!tooltip) return content;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={text} className="cursor-default">
          {content}
        </button>
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
};

const RoleList = ({ title, roles }: { title: string; roles: TFolderAccessActor["roles"] }) => (
  <>
    <p className="font-medium">{title}</p>
    {roles.map((role) => (
      <p key={role.slug}>{role.name}</p>
    ))}
  </>
);

export const ActorIdentity = ({ actor }: { actor: TFolderAccessActor }) => (
  <>
    <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-neutral/10 text-xs font-semibold text-accent">
      {actor.type === "identity" ? <BotIcon className="size-4" /> : actor.initials}
    </div>
    <div className="min-w-0 flex-1">
      <p className="truncate text-sm font-medium text-foreground">{actor.name}</p>
      <p className="truncate text-xs text-muted">{actor.subtitle}</p>
    </div>
  </>
);

type Props = {
  actor: TFolderAccessActor;
  isSelf?: boolean;
  isDisabled?: boolean;
  isPending?: boolean;
  folderPath: string;
  onSetTier: (tier: SecretFolderRole, isRecursive: boolean) => void;
  onSetRecursive: (isRecursive: boolean) => void;
  onSetTemporaryRange: (range: string) => void;
  onMakePermanent: () => void;
  onRemove: () => void;
  onManageInheritedAccess?: (secretPath: string) => void;
};

type GrantRowProps = Pick<Props, "actor" | "isSelf" | "isDisabled" | "isPending" | "folderPath"> & {
  footerNote?: string;
  onSetTier: (tier: SecretFolderRole, isRecursive: boolean) => void;
};

export const FolderAccessGrantRow = ({
  actor,
  isSelf,
  isDisabled,
  isPending,
  folderPath,
  footerNote,
  onSetTier
}: GrantRowProps) => {
  const [isRecursive, setIsRecursive] = useState(false);
  const note = [footerNote, isRecursive ? recursiveNoteOf(folderPath) : undefined]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={ROW_CLASS_NAME}>
      <ActorIdentity actor={actor} />
      <DropdownMenu
        onOpenChange={(open) => {
          if (!open) setIsRecursive(false);
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button variant="project" size="sm" className="shrink-0" isDisabled={isDisabled}>
            Grant Access
            <ChevronDownIcon />
          </Button>
        </DropdownMenuTrigger>
        <TierDropdown
          footerNote={note || undefined}
          isPending={isPending}
          closeOnSelect={isSelf}
          recursive={{
            label: subfolderToggleLabelOf(folderPath),
            checked: isRecursive,
            onCheckedChange: setIsRecursive
          }}
          onSelectTier={(tier) => onSetTier(tier, isRecursive)}
        />
      </DropdownMenu>
    </div>
  );
};

export const FolderAccessRow = ({
  actor,
  isSelf,
  isDisabled,
  isPending,
  folderPath,
  onSetTier,
  onSetRecursive,
  onSetTemporaryRange,
  onMakePermanent,
  onRemove,
  onManageInheritedAccess
}: Props) => {
  const [isTemporaryOpen, setIsTemporaryOpen] = useState(false);
  const [isRecursive, setIsRecursive] = useState(false);
  const [range, setRange] = useState(actor.access?.temporaryRange || DEFAULT_TEMPORARY_RANGE);

  const { access, inheritedAccess } = actor;
  const firstName = actor.name.split(" ")[0];
  const isRangeValid = isValidTemporaryRange(range);
  const isOverride = Boolean(access && actor.roles.length > 0);
  const grantState = grantStateOf(access);
  const removeTone = isOverride ? ("warning" as const) : ("danger" as const);

  const remainingTime = remainingTimeOf(access);
  const inheritedRemainingTime = remainingTimeOf(inheritedAccess);

  const openTemporary = () => {
    setRange(access?.temporaryRange || DEFAULT_TEMPORARY_RANGE);
    setIsTemporaryOpen(true);
  };

  // admins already have full access everywhere and cannot be granted folder access, so the row is
  // shown for completeness with no controls at all
  if (actor.isProjectAdmin) {
    return (
      <div className={ROW_CLASS_NAME}>
        <ActorIdentity actor={actor} />
        <div className="flex shrink-0 items-center gap-2">
          <RowNote
            icon={<CornerDownRightIcon />}
            text="Via Admin role"
            tooltip="Admins have full access to every folder."
          />
          <span className="flex items-center gap-1.5 text-sm text-foreground">
            <LockIcon className="size-3.5 text-muted" />
            Full Access
          </span>
        </div>
      </div>
    );
  }

  const inheritedTierLabel = inheritedAccess
    ? FOLDER_ROLE_TIER_LABELS[inheritedAccess.permission]
    : null;
  const inheritedExpiryLabel = (() => {
    if (!inheritedRemainingTime) return undefined;
    return inheritedRemainingTime.isExpired ? "Expired" : `${inheritedRemainingTime.value} left`;
  })();

  const grantedFooterNote = (() => {
    if (!access)
      return [
        `Choosing a tier overrides ${firstName}'s project role in this folder.`,
        isRecursive ? recursiveNoteOf(folderPath) : undefined
      ]
        .filter(Boolean)
        .join(" ");
    if (inheritedAccess)
      return `Also inherits ${inheritedTierLabel} from ${inheritedAccess.secretPath}; removing this access falls back to it.`;
    return undefined;
  })();

  const roleTitle = actor.roles.length > 1 ? "Project roles" : "Project role";
  const notes = ((): TRowNote[] => {
    if (access) {
      const source: TRowNote = isOverride
        ? {
            key: "source",
            icon: <ShieldAlertIcon />,
            text: "Overrides project role",
            tone: "warning",
            tooltip: <RoleList title="Overrides in this folder" roles={actor.roles} />
          }
        : { key: "source", icon: <FolderIcon />, text: "Granted in this folder" };
      return [source, ...expiryNoteFor(remainingTime)];
    }
    if (inheritedAccess) {
      const source: TRowNote = isRootFolderPath(inheritedAccess.secretPath)
        ? {
            key: "source",
            icon: <CornerLeftUpIcon />,
            text: "Via environment permissions",
            tooltip: "Applies to all folders in the environment"
          }
        : {
            key: "source",
            icon: <CornerLeftUpIcon />,
            text: `Via ${inheritedAccess.secretPath}`,
            tooltip: `Applies to ${inheritedAccess.secretPath} and all of its subfolders`
          };
      return [source, ...expiryNoteFor(inheritedRemainingTime)];
    }
    return [
      {
        key: "source",
        icon: <CornerDownRightIcon />,
        text: "Via project role",
        tooltip: <RoleList title={roleTitle} roles={actor.roles} />
      }
    ];
  })();

  const triggerLabel = (() => {
    if (access) return FOLDER_ROLE_TIER_LABELS[access.permission];
    if (inheritedTierLabel) return inheritedTierLabel;
    return "Override Access";
  })();

  return (
    <div className={ROW_CLASS_NAME}>
      <ActorIdentity actor={actor} />

      <div className="flex shrink-0 items-center gap-2">
        {notes.map(({ key, ...note }) => (
          <RowNote key={key} {...note} />
        ))}
        {access?.isPermissionRecursive && (
          <Badge
            variant="neutral"
            iconPosition="left"
            title={`Applies to ${access.secretPath} and all of its subfolders`}
          >
            <FolderTreeIcon />
            <span className="hidden sm:inline">
              {isRootFolderPath(access.secretPath) ? "Full Environment" : "Subfolders"}
            </span>
          </Badge>
        )}
        <DropdownMenu
          onOpenChange={(open) => {
            if (!open) setIsRecursive(false);
          }}
        >
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" isDisabled={isDisabled}>
              {triggerLabel}
              <ChevronDownIcon />
            </Button>
          </DropdownMenuTrigger>
          <TierDropdown
            activeTier={access?.permission ?? null}
            footerNote={grantedFooterNote}
            isPending={isPending}
            closeOnSelect={isSelf}
            inherited={
              !access && inheritedAccess
                ? {
                    tier: inheritedAccess.permission,
                    sourcePath: inheritedAccess.secretPath,
                    expiryLabel: inheritedExpiryLabel,
                    onManage: onManageInheritedAccess
                      ? () => onManageInheritedAccess(inheritedAccess.secretPath)
                      : undefined
                  }
                : undefined
            }
            recursive={{
              label: subfolderToggleLabelOf(folderPath),
              ...(access
                ? { checked: access.isPermissionRecursive, onCheckedChange: onSetRecursive }
                : { checked: isRecursive, onCheckedChange: setIsRecursive })
            }}
            temporaryLabel={
              remainingTime && remainingTime?.expiresAt ? (
                <span className="flex flex-1 items-center justify-between gap-3 whitespace-nowrap">
                  Edit Temporary Access
                  <span className="text-xs text-muted">
                    {remainingTime.isExpired ? "Expired" : `${remainingTime.value} left`}
                  </span>
                </span>
              ) : (
                "Add Temporary Access"
              )
            }
            onSelectTier={(tier) => onSetTier(tier, isRecursive)}
            onEditTemporaryAccess={access ? openTemporary : undefined}
            onRemove={access ? onRemove : undefined}
            removeLabel={
              {
                expired: "Clear Expired Access",
                temporary: isOverride ? "End Temporary Override" : "End Temporary Access",
                permanent: isOverride ? "Remove Access Override" : "Remove Folder Access"
              }[grantState]
            }
            removeVariant={grantState === "expired" ? "default" : removeTone}
          />
        </DropdownMenu>
      </div>

      <Dialog open={isTemporaryOpen} onOpenChange={setIsTemporaryOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Temporary Access</DialogTitle>
            <DialogDescription>
              Folder access for {actor.name} is revoked automatically once the duration elapses.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <Input
              value={range}
              onChange={(e) => setRange(e.target.value)}
              placeholder={DEFAULT_TEMPORARY_RANGE}
            />
            <div className="flex gap-1.5">
              {TEMPORARY_RANGE_PRESETS.map((preset) => (
                <Button key={preset} variant="outline" size="xs" onClick={() => setRange(preset)}>
                  {preset}
                </Button>
              ))}
            </div>
            {!isRangeValid && (
              <p className="text-xs text-danger">Enter a duration such as 30m, 4h or 1d.</p>
            )}
          </DialogBody>
          <DialogFooter>
            {remainingTime && remainingTime.expiresAt && (
              <Button
                variant="danger"
                className="mr-auto"
                onClick={() => {
                  onMakePermanent();
                  setIsTemporaryOpen(false);
                }}
              >
                Remove Expiration
              </Button>
            )}
            <Button variant="ghost" onClick={() => setIsTemporaryOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="project"
              isDisabled={!isRangeValid}
              onClick={() => {
                onSetTemporaryRange(range);
                setIsTemporaryOpen(false);
              }}
            >
              Apply
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
