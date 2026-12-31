import type { TSecretScanningLegacyPorts } from "../dependencies";

// Registered after construction, since the legacy services behind them are built later, so read per call.
export class LegacyPorts {
  private ports?: TSecretScanningLegacyPorts;

  register(ports: TSecretScanningLegacyPorts) {
    if (this.ports) throw new Error("Secret Scanning legacy ports are already registered");
    this.ports = ports;
  }

  assertRegistered() {
    this.get();
  }

  get(): TSecretScanningLegacyPorts {
    if (!this.ports) throw new Error("SecretScanningEeModule.registerLegacyPorts has not been called");
    return this.ports;
  }
}
