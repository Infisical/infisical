import { createContext, useContext } from "react";

type TServiceVariables = {
  /**
   * Keys the form references that Agent Vault has confirmed no text variable has, an OAuth variable's included. A key
   * still being checked is not in it.
   */
  missingKeys: ReadonlySet<string>;
  /** The keys each stored value uses, by field. The values never return, so the fields list these. */
  storedKeys: {
    secret: string[];
    username: string[];
    customHeaders: Record<string, string[]>;
    substitutions: Record<string, string[]>;
  };
};

export const NO_STORED_KEYS: TServiceVariables["storedKeys"] = {
  secret: [],
  username: [],
  customHeaders: {},
  substitutions: {}
};

export const NO_MISSING_KEYS: ReadonlySet<string> = new Set();

export const ServiceVariablesContext = createContext<TServiceVariables>({
  missingKeys: NO_MISSING_KEYS,
  storedKeys: NO_STORED_KEYS
});

export const useServiceVariables = () => useContext(ServiceVariablesContext);

export const useMissingVariableKeys = () => useServiceVariables().missingKeys;
