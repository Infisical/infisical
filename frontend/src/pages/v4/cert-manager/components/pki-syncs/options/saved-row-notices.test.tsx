import assert from "node:assert/strict";
import type { JSX } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";

import type { TPkiSyncForm } from "@app/components/pki-syncs/forms/schemas/pki-sync-schema";

import { PkiSyncDraftProvider, usePkiSyncDraftState } from "../fields";
import { WindowsCertificateStoreSyncOptions } from "./destination-options";
import { PkiSyncIisBindingsFields } from "./iis-bindings-fields";

const BINDING_NOTICE = "Removing a binding here doesn&#x27;t change IIS.";
const ACCOUNT_NOTICE = "Removing an account here doesn&#x27;t change the server.";

const shop = {
  siteName: "Shop",
  ipAddress: "*",
  port: 443,
  hostname: "shop.example.com",
  sni: true
};
const blog = {
  siteName: "Blog",
  ipAddress: "*",
  port: 443,
  hostname: "blog.example.com",
  sni: true
};

const form = (syncOptions: Record<string, unknown>) =>
  ({ destination: "windows-certificate-store", syncOptions }) as unknown as TPkiSyncForm;

const render = (
  fields: JSX.Element,
  saved: Record<string, unknown>,
  current: Record<string, unknown>
) =>
  renderToStaticMarkup(
    <PkiSyncDraftProvider
      draft={
        {
          values: form(current),
          saved: form(saved),
          errors: {},
          setValue: () => {}
        } as never
      }
    >
      {fields}
    </PkiSyncDraftProvider>
  );

describe("the v4 sheets' IIS bindings field", () => {
  const bindings = (saved: unknown[], current: unknown[]) => {
    const html = render(
      <PkiSyncIisBindingsFields />,
      { iisBindings: saved },
      { iisBindings: current }
    );
    assert.ok(html.includes("Add binding"));
    return html;
  };

  it("says IIS keeps a saved binding that was removed", () => {
    assert.ok(bindings([shop, blog], [blog]).includes(BINDING_NOTICE));
  });

  it("says so when a saved binding was changed, since the saved one is no longer listed", () => {
    assert.ok(bindings([shop], [{ ...shop, port: 8443 }]).includes(BINDING_NOTICE));
  });

  it("says so when the saved binding was replaced by more bindings than were saved", () => {
    assert.ok(bindings([shop], [blog, { ...blog, port: 8443 }]).includes(BINDING_NOTICE));
  });

  it("says so in a sheet whose draft started from the saved sync and then lost the binding", () => {
    const Sheet = () => {
      const { draft } = usePkiSyncDraftState(() => form({ iisBindings: [shop, blog] }));
      const listed = (draft.values.syncOptions as { iisBindings: unknown[] }).iisBindings;
      if (listed.length === 2) draft.setValue("syncOptions.iisBindings", [blog]);
      return (
        <PkiSyncDraftProvider draft={draft}>
          <PkiSyncIisBindingsFields />
        </PkiSyncDraftProvider>
      );
    };
    const html = renderToStaticMarkup(<Sheet />);
    assert.ok(html.includes("Binding 1") && !html.includes("Binding 2"));
    assert.ok(html.includes(BINDING_NOTICE));
  });

  it("says nothing when only unsaved bindings were added or removed, or a name changed case", () => {
    assert.ok(!bindings([shop], [shop, blog]).includes(BINDING_NOTICE));
    assert.ok(!bindings([], [blog]).includes(BINDING_NOTICE));
    assert.ok(
      !bindings([shop], [{ ...shop, siteName: " shop ", hostname: "SHOP.example.com" }]).includes(
        BINDING_NOTICE
      )
    );
  });
});

describe("the v4 sheets' private key access field", () => {
  const accounts = (saved: string[], current: string[]) => {
    const html = render(
      <WindowsCertificateStoreSyncOptions />,
      { privateKeyAccess: saved.map((identity) => ({ identity })) },
      { privateKeyAccess: current.map((identity) => ({ identity })) }
    );
    assert.ok(html.includes("Add account"));
    return html;
  };

  it("says the server keeps a saved account that was removed", () => {
    assert.ok(accounts(["CORP\\svc-shop", "IIS_IUSRS"], ["IIS_IUSRS"]).includes(ACCOUNT_NOTICE));
  });

  it("says nothing when only unsaved accounts were added or removed, or a name changed case", () => {
    assert.ok(!accounts(["IIS_IUSRS"], ["IIS_IUSRS", "CORP\\svc-shop"]).includes(ACCOUNT_NOTICE));
    assert.ok(!accounts([], ["CORP\\svc-shop"]).includes(ACCOUNT_NOTICE));
    assert.ok(!accounts(["CORP\\svc-shop"], [" corp\\SVC-shop "]).includes(ACCOUNT_NOTICE));
  });
});
