import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";

import type { KeyEntries } from "./use-key-entries";

export const LOOKUP_BLOCK = "Load every environment first";

export function KeyLookupError({ name, lookup }: { name: string; lookup: KeyEntries }) {
  return (
    <Alert
      tone="bad"
      title={`Couldn't load ${name} in every environment`}
      actions={
        <Button variant="outline" size="xs" loading={lookup.retrying} onClick={lookup.retry}>
          Retry
        </Button>
      }
    >
      A filter hides some copies, and they could not be loaded. Retry before choosing environments.
    </Alert>
  );
}
