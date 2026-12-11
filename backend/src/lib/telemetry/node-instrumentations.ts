import type { Instrumentation } from "@opentelemetry/instrumentation";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { RuntimeNodeInstrumentation } from "@opentelemetry/instrumentation-runtime-node";

// Constructing HttpInstrumentation is what hooks node:http, so a disabled one must never be built.
export const createNodeInstrumentations = ({
  httpInstrumentationEnabled
}: {
  httpInstrumentationEnabled: boolean;
}): Instrumentation[] => [
  ...(httpInstrumentationEnabled ? [new HttpInstrumentation()] : []),
  new RuntimeNodeInstrumentation()
];
