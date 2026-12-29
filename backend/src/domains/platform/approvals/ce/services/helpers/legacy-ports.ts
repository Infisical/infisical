import { TApprovalsLegacyPorts } from "../dependencies";

// Registered after construction, since the legacy services behind them are built later, so read per call.
export class LegacyPorts {
  private ports?: TApprovalsLegacyPorts;

  register(ports: TApprovalsLegacyPorts): void {
    if (this.ports) throw new Error("Approvals legacy ports are already registered");
    this.ports = ports;
  }

  assertRegistered(): void {
    this.get();
  }

  get(): TApprovalsLegacyPorts {
    if (!this.ports) throw new Error("ApprovalsModule.registerLegacyPorts has not been called");
    return this.ports;
  }
}
