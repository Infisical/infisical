import { isPasswordBreached } from "@app/lib/validator/breached-password";

import { TBreachedPasswordClient } from "../../services/dependencies";

// Have I Been Pwned's range API, queried by the lib helper, which sends only a hash prefix and fails open.
export class BreachedPasswordClient implements TBreachedPasswordClient {
  // eslint-disable-next-line class-methods-use-this
  isBreached(password: string): Promise<boolean> {
    return isPasswordBreached(password);
  }
}
