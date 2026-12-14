import { TAppConnectionsLegacyPorts } from "../dependencies";

/**
 * Holds what the module is handed after construction. The services that need it are built before the code that
 * provides it, so they read it per call.
 */
export class LegacyPorts {
  private ports?: TAppConnectionsLegacyPorts;

  register(ports: TAppConnectionsLegacyPorts) {
    if (this.ports) throw new Error("App Connections legacy ports are already registered");
    this.ports = ports;
  }

  assertRegistered() {
    this.get();
  }

  get(): TAppConnectionsLegacyPorts {
    if (!this.ports) throw new Error("AppConnectionsModule.registerLegacyPorts has not been called");
    return this.ports;
  }
}
