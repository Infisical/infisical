import { TAppConnectionsDependents } from "../dependencies";

/** Filled in by `AppConnectionsModule.register` once the products are built, so read it per call. */
export class AppConnectionsDependents {
  private dependents?: TAppConnectionsDependents;

  register(dependents: TAppConnectionsDependents) {
    if (this.dependents) throw new Error("App Connections dependents are already registered");
    this.dependents = dependents;
  }

  assertRegistered() {
    this.get();
  }

  get(): TAppConnectionsDependents {
    if (!this.dependents) throw new Error("AppConnectionsModule.register has not been called");
    return this.dependents;
  }
}
