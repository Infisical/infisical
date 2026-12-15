import { TAppConnectionsLegacyPorts } from "../dependencies";

/** Filled in after construction since those services get built later, so read it per call. */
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

  /** For code built before registration: each call reads the registered port. */
  deferred(): Pick<TAppConnectionsLegacyPorts, "gitHubAppDAL" | "oidcIssuerService"> {
    return {
      gitHubAppDAL: { findOne: (filter, tx) => this.get().gitHubAppDAL.findOne(filter, tx) },
      oidcIssuerService: { signToken: (dto) => this.get().oidcIssuerService.signToken(dto) }
    };
  }
}
