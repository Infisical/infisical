import { createRequire } from "node:module";

import { isWrapped, registerInstrumentations } from "@opentelemetry/instrumentation";
import { RuntimeNodeInstrumentation } from "@opentelemetry/instrumentation-runtime-node";

import { createNodeInstrumentations } from "./node-instrumentations";

// Control for node-instrumentations.test.ts: proves the same probe does see the patch, so the disabled
// assertion there can't pass just because requiring http never reached the hook.
describe("createNodeInstrumentations with HTTP instrumentation enabled", () => {
  test("patches node:http alongside the runtime instrumentation", () => {
    const instrumentations = createNodeInstrumentations({ httpInstrumentationEnabled: true });
    const unregister = registerInstrumentations({ instrumentations });
    try {
      expect(instrumentations.some((i) => i instanceof RuntimeNodeInstrumentation)).toBe(true);
      const http = createRequire(`${process.cwd()}/`)("http") as typeof import("node:http");
      expect(isWrapped(Reflect.get(http.Server.prototype, "emit"))).toBe(true);
    } finally {
      unregister();
    }
  });
});
