import { RuleViolationError } from "@app/domains/lib/errors";

import type { TStreamEventPayload } from "../../ce/services/dependencies";
import { LogProvider, MASKED_CREDENTIAL_VALUE } from "../models/audit-log-stream";
import type {
  TLogStreamBatchLimit,
  TLogStreamCredentials,
  TLogStreamProviderClient,
  TLogStreamProviderOption
} from "../services/dependencies";

// Records what it sends. Set refuseCredentials or failWith to make the destination refuse.
export class FakeLogStreamProviderClient implements TLogStreamProviderClient {
  readonly option: TLogStreamProviderOption;

  readonly batches: { credentials: TLogStreamCredentials; events: TStreamEventPayload[] }[] = [];

  readonly singles: { credentials: TLogStreamCredentials; event: TStreamEventPayload }[] = [];

  refuseCredentials: string | null = null;

  failWith: Error | null = null;

  sendOne?: TLogStreamProviderClient["sendOne"];

  constructor(
    provider: LogProvider = LogProvider.Custom,
    readonly batchLimit: TLogStreamBatchLimit = { maxLogs: 100, maxBytes: 1_000_000 },
    { supportsSingle = false }: { supportsSingle?: boolean } = {}
  ) {
    this.option = { name: provider, provider };
    if (supportsSingle) {
      this.sendOne = async (credentials, event) => {
        if (this.failWith) throw this.failWith;
        this.singles.push({ credentials, event });
      };
    }
  }

  async validateCredentials(credentials: TLogStreamCredentials): Promise<TLogStreamCredentials> {
    if (this.refuseCredentials) {
      throw new RuleViolationError({ message: `Failed to connect with upstream source: ${this.refuseCredentials}` });
    }
    return credentials;
  }

  // eslint-disable-next-line class-methods-use-this
  async restoreMaskedValues(
    credentials: TLogStreamCredentials,
    readStored: () => Promise<TLogStreamCredentials>
  ): Promise<TLogStreamCredentials> {
    const masked = Object.keys(credentials).filter((key) => credentials[key] === MASKED_CREDENTIAL_VALUE);
    if (masked.length === 0) return credentials;
    const stored = await readStored();
    return { ...credentials, ...Object.fromEntries(masked.map((key) => [key, stored[key]])) };
  }

  async sendBatch(credentials: TLogStreamCredentials, events: TStreamEventPayload[]): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.batches.push({ credentials, events });
  }

  // eslint-disable-next-line class-methods-use-this
  destinationHost(credentials: TLogStreamCredentials): string {
    try {
      return new URL(String(credentials.url)).hostname;
    } catch {
      return "";
    }
  }
}
