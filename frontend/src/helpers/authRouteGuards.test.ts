import type { QueryClient } from "@tanstack/react-query";
import { isRedirect } from "@tanstack/react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { acceptSignupInvite } from "./authRouteGuards";

const { verifySignupInviteMock, createNotificationMock, setSignupTokenMock, setAuthTokenMock } =
  vi.hoisted(() => ({
    verifySignupInviteMock: vi.fn(),
    createNotificationMock: vi.fn(),
    setSignupTokenMock: vi.fn(),
    setAuthTokenMock: vi.fn()
  }));

vi.mock("@app/components/notifications", () => ({
  createNotification: createNotificationMock
}));

vi.mock("@app/components/utilities/SecurityClient", () => ({
  default: { setSignupToken: setSignupTokenMock }
}));

vi.mock("@app/hooks/api/auth/queries", () => ({
  authKeys: { getAuthToken: ["auth-token"] },
  fetchAuthToken: vi.fn(),
  selectOrganization: vi.fn(),
  verifySignupInvite: verifySignupInviteMock
}));

vi.mock("@app/hooks/api/reactQuery", () => ({
  onRequestError: vi.fn(),
  setAuthToken: setAuthTokenMock
}));

const makeContext = (authData: { token: string } | null = null) => ({
  queryClient: {
    ensureQueryData: authData
      ? vi.fn().mockResolvedValue(authData)
      : vi.fn().mockRejectedValue(new Error("unauthenticated"))
  } as unknown as QueryClient,
  serverConfig: { initialized: true } as Parameters<
    typeof acceptSignupInvite
  >[0]["context"]["serverConfig"]
});

describe("acceptSignupInvite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns an invalid-link error instead of throwing URIError for malformed email encoding", async () => {
    const result = await acceptSignupInvite({
      context: makeContext(),
      search: { token: "invite-code", to: "%E0%A4%A", organization_id: "org-1" }
    });

    expect(result).toEqual({
      inviteEmail: "%E0%A4%A",
      error: "This invitation link is invalid or has expired."
    });
    expect(verifySignupInviteMock).not.toHaveBeenCalled();
  });

  it("rethrows the login redirect for an accepted existing-user invitation", async () => {
    verifySignupInviteMock.mockResolvedValue({});

    let caught: unknown;
    try {
      await acceptSignupInvite({
        context: makeContext(null),
        search: { token: "invite-code", to: "ada%40acme.dev", organization_id: "org-1" }
      });
    } catch (error) {
      caught = error;
    }

    expect(isRedirect(caught)).toBe(true);
    expect((caught as { to?: string }).to).toBe("/login");
    expect(createNotificationMock).toHaveBeenCalledOnce();
  });

  it("rethrows the select-organization redirect for a logged-in user", async () => {
    verifySignupInviteMock.mockResolvedValue({});

    let caught: unknown;
    try {
      await acceptSignupInvite({
        context: makeContext({ token: "session-jwt" }),
        search: { token: "invite-code", to: "ada%40acme.dev", organization_id: "org-1" }
      });
    } catch (error) {
      caught = error;
    }

    expect(isRedirect(caught)).toBe(true);
    expect(caught).toMatchObject({
      to: "/login/select-organization",
      search: { org_id: "org-1" }
    });
    expect(setAuthTokenMock).toHaveBeenCalledWith("session-jwt");
  });

  it("does not mistake a non-redirect error carrying a `to` field for a redirect", async () => {
    verifySignupInviteMock.mockRejectedValue({
      to: "/should-not-redirect",
      message: "Invite expired"
    });

    const result = await acceptSignupInvite({
      context: makeContext(null),
      search: { token: "invite-code", to: "ada%40acme.dev", organization_id: "org-1" }
    });

    expect(result).toEqual({
      inviteEmail: "ada@acme.dev",
      error: "Invite expired"
    });
  });

  it("stores the signup token and returns invite details for a new user", async () => {
    verifySignupInviteMock.mockResolvedValue({
      token: "signup-token",
      organizationName: "Acme Corp"
    });

    const result = await acceptSignupInvite({
      context: makeContext(null),
      search: { token: "invite-code", to: "ada%40acme.dev", organization_id: "org-1" }
    });

    expect(setSignupTokenMock).toHaveBeenCalledWith("signup-token");
    expect(result).toEqual({
      inviteEmail: "ada@acme.dev",
      inviteOrganizationName: "Acme Corp"
    });
  });
});
