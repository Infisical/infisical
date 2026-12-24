import { Alert, AlertAction, AlertDescription } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";

import { environmentLabel } from "../flows/shared";
import { type PendingChange, pendingTarget } from "./pending";

type Place = { key: string; label: string; where: string; count: number; open: () => void };

export function DraftsElsewhereLine({
  pending,
  multipleCount,
  onOpen,
  onOpenMultiple
}: {
  pending: readonly PendingChange[];
  multipleCount: number;
  onOpen: (environment: string, path: string) => void;
  onOpenMultiple: () => void;
}) {
  const places = new Map<string, Place>();
  if (multipleCount)
    places.set("multiple", {
      key: "multiple",
      label: "All environments",
      where: "All environments",
      count: multipleCount,
      open: onOpenMultiple
    });
  pending.forEach((change) => {
    const { environment, path } = pendingTarget(change);
    const key = JSON.stringify([environment, path]);
    const name = environmentLabel(environment);
    places.set(key, {
      key,
      label: `${name} ${path}`,
      where: path === "/" ? `the root of ${name}` : `${name} ${path}`,
      count: (places.get(key)?.count ?? 0) + 1,
      open: () => onOpen(environment, path)
    });
  });
  const [first, ...rest] = places.values();
  if (!first) return null;
  const total = pending.length + multipleCount;
  const where = rest.length ? `${rest.length + 1} other places` : first.where;
  return (
    <Alert tone="warn">
      <AlertDescription>
        {total === 1
          ? `1 change in ${where} isn't saved yet.`
          : `${total} changes in ${where} aren't saved yet.`}
      </AlertDescription>
      <AlertAction>
        {rest.length ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="xs">
                Go to changes
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {[first, ...rest].map((place) => (
                <DropdownMenuItem key={place.key} onSelect={place.open}>
                  {place.label} ({place.count})
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <Button variant="outline" size="xs" onClick={first.open}>
            Go to changes
          </Button>
        )}
      </AlertAction>
    </Alert>
  );
}
