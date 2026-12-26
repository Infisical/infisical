// @vitest-environment jsdom
import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  PkiCloudLocationKind,
  PkiInstallationLocationType,
  type TPkiInstallation
} from "@app/hooks/api/pkiDiscovery/types";

import { BadgeList, installationTypeLabel, UnattachedBadge } from "./discovery-shared";

const installation = (
  locationType: PkiInstallationLocationType,
  locationDetails: TPkiInstallation["locationDetails"] = {}
) => ({ locationType, locationDetails }) as TPkiInstallation;

const acmCertificate = (inUse?: boolean) =>
  installation(PkiInstallationLocationType.Cloud, {
    kind: PkiCloudLocationKind.AwsAcmCertificate,
    awsService: "acm",
    inUse
  });
const awsResource = (awsService?: string) =>
  installation(PkiInstallationLocationType.Cloud, {
    kind: PkiCloudLocationKind.AwsResource,
    awsService
  });

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();

      unobserve = vi.fn();

      disconnect = vi.fn();
    }
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  React.act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = (node: React.ReactNode) =>
  React.act(() => root.render(<TooltipProvider>{node}</TooltipProvider>));

const hover = async (text: string) => {
  const badge = [...host.querySelectorAll<HTMLElement>("[data-slot]")].find(
    (item) => item.hasAttribute("data-tone") && item.textContent?.startsWith(text)
  );
  expect(badge, `Missing the ${text} badge`).toBeDefined();
  React.act(() => {
    badge!.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
  });
  return vi.waitFor(() => {
    const tooltip = document.querySelector('[role="tooltip"]');
    expect(tooltip).not.toBeNull();
    return tooltip!.textContent;
  });
};

describe("the type of an installation", () => {
  it.each([
    ["ACM store", acmCertificate()],
    ["Load Balancer", awsResource("elasticloadbalancing")],
    ["CDN", awsResource("cloudfront")],
    ["API Gateway", awsResource("apigateway")],
    ["workspaces-web", awsResource("workspaces-web")],
    ["AWS resource", awsResource()],
    ["AWS resource", awsResource("unknown")],
    ["TLS endpoint", installation(PkiInstallationLocationType.Network)],
    ["File", installation(PkiInstallationLocationType.Filesystem)],
    ["Keystore", installation(PkiInstallationLocationType.Keystore)],
    ["Windows certificate store", installation(PkiInstallationLocationType.OsStore)],
    ["Kubernetes secret", installation(PkiInstallationLocationType.KubernetesSecret)]
  ])("reads %s", (label, row) => {
    expect(installationTypeLabel(row)).toBe(label);
  });
});

describe("the Unattached badge", () => {
  it("marks an ACM certificate no AWS resource uses, and says why on hover", async () => {
    render(<UnattachedBadge installation={acmCertificate(false)} />);
    expect(host.textContent).toContain("Unattached");
    expect(await hover("Unattached")).toBe("No AWS resource uses this certificate.");
  });

  it.each([
    ["an ACM certificate in use", acmCertificate(true)],
    ["an ACM certificate whose use isn't known", acmCertificate()],
    ["a load balancer", awsResource("elasticloadbalancing")],
    ["a TLS endpoint", installation(PkiInstallationLocationType.Network)]
  ])("isn't shown for %s", (_, row) => {
    render(<UnattachedBadge installation={row} />);
    expect(host.textContent).toBe("");
  });
});

it("keeps badges with the same text apart, such as two deleted connections", () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const items = ["Deleted connection", "Deleted connection"];
  render(<BadgeList items={items} max={3} />);
  expect(host.textContent).toBe(items.join(""));
  expect(consoleError).not.toHaveBeenCalled();
  consoleError.mockRestore();
});

describe("a badge list that got only some of its items", () => {
  it("counts and names the rest in the +N chip", async () => {
    render(<BadgeList items={["a", "b", "c"]} total={5} max={1} />);
    expect(host.textContent).toBe("a+4");
    expect(await hover("+4")).toBe("a, b, c, and 2 more");
  });
});
