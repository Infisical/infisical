import { createRequire } from "node:module";

import { isWrapped, registerInstrumentations } from "@opentelemetry/instrumentation";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { RuntimeNodeInstrumentation } from "@opentelemetry/instrumentation-runtime-node";

import { createNodeInstrumentations } from "./node-instrumentations";

// The require hook caches http on first load, so the enabled control lives in
// node-instrumentations-enabled.test.ts, where file isolation gives it a fresh process.
describe("createNodeInstrumentations with HTTP instrumentation disabled", () => {
  test("keeps the runtime instrumentation and leaves node:http unpatched", () => {
    const instrumentations = createNodeInstrumentations({ httpInstrumentationEnabled: false });
    const unregister = registerInstrumentations({ instrumentations });
    try {
      expect(instrumentations.some((i) => i instanceof HttpInstrumentation)).toBe(false);
      expect(instrumentations.some((i) => i instanceof RuntimeNodeInstrumentation)).toBe(true);
      const http = createRequire(`${process.cwd()}/`)("http") as typeof import("node:http");
      expect(isWrapped(Reflect.get(http.Server.prototype, "emit"))).toBe(false);
    } finally {
      unregister();
    }
  });
});
