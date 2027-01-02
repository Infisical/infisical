import { renderToStaticMarkup } from "react-dom/server";
import { FormProvider, useForm } from "react-hook-form";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SecretSync } from "@app/hooks/api/secretSyncs/enums";

import type { SecretsOptionsAdapter } from "../../../../data/secrets/contract-options";
import { CORE_SYNC_VIEWS } from "./destination-fields";

const { useVercelOrganizations, combobox } = vi.hoisted(() => ({
  useVercelOrganizations: vi.fn<SecretsOptionsAdapter["useVercelOrganizations"]>(),
  combobox: vi.fn<(props: { label: string }) => null>()
}));

vi.mock("../../../../data/adapters", () => ({ useV4Adapter: () => ({ useVercelOrganizations }) }));
vi.mock("../../../../components/connection-create-action", () => ({
  useConnectionCreateAction: () => ({})
}));
vi.mock("@infisical/cipher/ui/combobox", () => ({ Combobox: combobox }));

const message =
  "Unable to load Vercel teams and projects. Check the connection's API token or try again later.";

const { Destination } = CORE_SYNC_VIEWS[SecretSync.Vercel];

const renderFields = (
  scope: "project" | "team",
  { connectionId = "connection-id", missingProject = false } = {}
) => {
  const Form = () => {
    const form = useForm({
      defaultValues: {
        destination: SecretSync.Vercel,
        connection: { id: connectionId, name: "Vercel" },
        destinationConfig: { scope, env: "production", teamId: "team_123", app: "" }
      },
      errors: missingProject
        ? { destinationConfig: { app: { type: "required", message: "Select a Vercel project." } } }
        : undefined
    });

    return (
      <FormProvider {...form}>
        <Destination />
      </FormProvider>
    );
  };

  return renderToStaticMarkup(<Form />);
};

const pickerProps = (label: string) =>
  combobox.mock.calls.map(([props]) => props).find((props) => props.label === label);

beforeEach(() => {
  useVercelOrganizations.mockReset().mockReturnValue({ data: [], isPending: false, error: null });
  combobox.mockReset().mockReturnValue(null);
});

describe("v4 Vercel destination discovery", () => {
  it.each([
    { scope: "project", labels: ["Vercel project"] },
    { scope: "team", labels: ["Team", "Target projects"] }
  ] as const)(
    "shows a safe failure message on the $scope destination pickers",
    ({ scope, labels }) => {
      useVercelOrganizations.mockReturnValue({
        data: undefined,
        isPending: false,
        error: new Error("Provider details containing a private-token")
      });

      const markup = renderFields(scope);

      expect(markup).toContain("Unable to load Vercel teams and projects.");
      expect(markup).not.toContain("private-token");
      expect(useVercelOrganizations).toHaveBeenCalledWith("connection-id", { enabled: true });
      labels.forEach((label) => {
        expect(pickerProps(label)).toMatchObject({
          "aria-invalid": true,
          "aria-describedby": expect.any(String),
          invalid: true,
          emptyText: message
        });
      });
    }
  );

  it.each(["project", "team"] as const)(
    "keeps an empty successful response valid in %s scope",
    (scope) => {
      const markup = renderFields(scope);

      expect(markup).not.toContain("Unable to load Vercel teams and projects.");
      if (scope === "project") {
        expect(pickerProps("Vercel project")).toMatchObject({
          options: [],
          invalid: false,
          emptyText: "No projects found."
        });
      } else {
        expect(pickerProps("Team")).toMatchObject({ options: [], invalid: false });
        expect(pickerProps("Target projects")).toMatchObject({ options: [], invalid: false });
      }
    }
  );

  it("leaves discovery disabled before a connection is selected", () => {
    const markup = renderFields("project", { connectionId: "" });

    expect(useVercelOrganizations).toHaveBeenCalledWith("", { enabled: false });
    expect(pickerProps("Vercel project")).toMatchObject({ disabled: true, invalid: false });
    expect(markup).not.toContain("Unable to load Vercel teams and projects.");
  });

  it("shows why the project picker is empty even when the form requires a project", () => {
    useVercelOrganizations.mockReturnValue({
      data: undefined,
      isPending: false,
      error: new Error("Vercel unavailable")
    });

    expect(renderFields("project", { missingProject: true })).toContain(
      "Unable to load Vercel teams and projects."
    );
  });
});
