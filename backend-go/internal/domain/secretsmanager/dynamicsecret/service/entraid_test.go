package service

import (
	"context"
	"testing"
)

func TestEntraIDUsers(t *testing.T) {
	h := newHarness(t)
	in := EntraIDUsersInput{TenantID: "t", ApplicationID: "a", ClientSecret: "s", ProjectSlug: "project"}
	users, err := h.svc.EntraIDUsers(context.Background(), h.actor, in)
	if err != nil || len(users) != 1 {
		t.Fatalf("got %v, %v", users, err)
	}

	h.ability.denied[ActionReadRootCredential] = true
	_, err = h.svc.EntraIDUsers(context.Background(), h.actor, in)
	assertStatus(t, err, 403, "")
}

func TestEntraIDUsersRefusesScopedOAuthTokens(t *testing.T) {
	h := newHarness(t)
	h.actor.OAuthClientID = "client"
	h.actor.OAuthScopes = []string{"secrets:read"}
	_, err := h.svc.EntraIDUsers(context.Background(), h.actor, EntraIDUsersInput{ProjectSlug: "project"})
	assertStatus(t, err, 403, "An OAuth application with scoped access can't use this lookup. Sign in to Infisical to set up the dynamic secret.")
}
