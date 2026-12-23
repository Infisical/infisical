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

type Location = { environment: string; path: string; count: number };

const changes = (count: number) => `${count} ${count === 1 ? "change" : "changes"}`;
const verb = (count: number) => (count === 1 ? "isn't" : "aren't");

export const draftLocations = (pending: readonly PendingChange[]) => {
  const locations = new Map<string, Location>();
  pending.forEach((change) => {
    const { environment, path } = pendingTarget(change);
    const key = JSON.stringify([environment, path]);
    const location = locations.get(key) ?? { environment, path, count: 0 };
    locations.set(key, { ...location, count: location.count + 1 });
  });
  return [...locations.values()];
};

export function DraftsElsewhereLine({
  pending,
  onOpen
}: {
  pending: readonly PendingChange[];
  onOpen: (environment: string, path: string) => void;
}) {
  const locations = draftLocations(pending);
  if (!locations.length) return null;
  const where = (location: Location) =>
    location.path === "/"
      ? `the root of ${environmentLabel(location.environment)}`
      : `${environmentLabel(location.environment)} ${location.path}`;
  const [only] = locations;
  return (
    <Alert tone="warn">
      <AlertDescription>
        {locations.length === 1
          ? `${changes(only.count)} in ${where(only)} ${verb(only.count)} saved yet.`
          : `${changes(pending.length)} in ${locations.length} other places ${verb(pending.length)} saved yet.`}
      </AlertDescription>
      <AlertAction>
        {locations.length === 1 ? (
          <Button variant="outline" size="xs" onClick={() => onOpen(only.environment, only.path)}>
            Go to changes
          </Button>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="xs">
                Go to changes
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {locations.map((location) => (
                <DropdownMenuItem
                  key={`${location.environment}:${location.path}`}
                  onSelect={() => onOpen(location.environment, location.path)}
                >
                  {environmentLabel(location.environment)} {location.path} ({location.count})
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </AlertAction>
    </Alert>
  );
}
