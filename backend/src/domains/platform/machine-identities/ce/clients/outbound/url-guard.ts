import { blockLocalAndPrivateIpAddresses } from "@app/lib/validator";

import { TOutboundUrlGuard } from "../../services/dependencies";

export class OutboundUrlGuard implements TOutboundUrlGuard {
  // eslint-disable-next-line class-methods-use-this
  async assertAllowed(url: string): Promise<void> {
    await blockLocalAndPrivateIpAddresses(url);
  }
}
