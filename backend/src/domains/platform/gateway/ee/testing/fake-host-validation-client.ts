import { RuleViolationError } from "@app/domains/lib/errors";

import { THostValidationClient } from "../services/dependencies";

// Allows every host. Add a host or direct address to `refused` to make its check throw a RuleViolationError with that
// message.
export class FakeHostValidationClient implements THostValidationClient {
  readonly checkedRelayHosts: string[] = [];

  readonly checkedDirectAddresses: string[] = [];

  readonly refused = new Map<string, string>();

  async assertDirectAddressDialable(directAddress: string): Promise<void> {
    this.checkedDirectAddresses.push(directAddress);
    this.refuseIfListed(directAddress);
  }

  async assertRelayHostValid(host: string): Promise<void> {
    this.checkedRelayHosts.push(host);
    this.refuseIfListed(host);
  }

  private refuseIfListed(value: string) {
    const message = this.refused.get(value);
    if (message) throw new RuleViolationError({ message });
  }
}
