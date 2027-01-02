package auth

import (
	"testing"

	"github.com/google/uuid"
)

func TestActorRef_EqualsMatchesTheSameUUIDInAnotherCase(t *testing.T) {
	id := "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b"
	upper := ActorRef{Kind: ActorKindUser, ID: "6F1C2A3B-4D5E-4F60-8A7B-9C0D1E2F3A4B"}
	if !upper.Equals(ActorRef{Kind: ActorKindUser, ID: id}) {
		t.Fatal("the same uuid in another case should match")
	}
	if (ActorRef{Kind: ActorKindUser, ID: id}).Equals(ActorRef{Kind: ActorKindIdentity, ID: id}) {
		t.Fatal("another kind with the same id should not match")
	}
}

func TestEffectiveActor(t *testing.T) {
	user := &Identity{Actor: ActorTypeUser, ActorID: uuid.New()}
	assumedID := uuid.New()
	ctx := WithAssumedPrivilege(t.Context(), &AssumedPrivilegeDetails{ProjectID: "p1", RequesterID: user.ActorID, ActorType: ActorTypeIdentity, ActorID: assumedID})

	got, err := EffectiveActor(ctx, user, "p1")
	if err != nil || got != (ActorRef{Kind: ActorKindIdentity, ID: assumedID.String()}) {
		t.Fatalf("inside the project the assumed actor is effective, got %+v, %v", got, err)
	}
	for _, projectID := range []string{"p2", ""} {
		got, err = EffectiveActor(ctx, user, projectID)
		if err != nil || got != (ActorRef{Kind: ActorKindUser, ID: user.ActorID.String()}) {
			t.Fatalf("project %q: the caller is effective, got %+v, %v", projectID, got, err)
		}
	}
	if _, err := EffectiveActor(ctx, &Identity{Actor: ActorTypeService}, "p1"); err == nil {
		t.Fatal("a service token cannot hold access")
	}
}

func TestSsoPolicy_RefusalFor(t *testing.T) {
	root := uuid.New()
	if refusal := (SsoPolicy{RootOrgID: root}).RefusalFor(AuthMethodEmail, uuid.New()); refusal != nil {
		t.Fatalf("no enforcement refuses nobody, got %+v", refusal)
	}
	google := SsoPolicy{RootOrgID: root, GoogleSsoAuthEnforced: true}
	if refusal := google.RefusalFor(AuthMethodGoogleSaml, uuid.Nil); refusal == nil || refusal.Name != SsoRequiredErrorName {
		t.Fatalf("Google SSO enforcement admits only Google sign-in, got %+v", refusal)
	}
	if refusal := google.RefusalFor(AuthMethodGoogle, uuid.Nil); refusal != nil {
		t.Fatalf("got %+v", refusal)
	}
	enforced := SsoPolicy{RootOrgID: root, AuthEnforced: true}
	for _, method := range []ActorAuthMethod{AuthMethodEmail, AuthMethodGoogle, AuthMethodGithub, AuthMethodGitlab} {
		if refusal := enforced.RefusalFor(method, uuid.Nil); refusal == nil || refusal.Name != SsoRequiredErrorName {
			t.Fatalf("%s should be refused, got %+v", method, refusal)
		}
	}
	for _, method := range []ActorAuthMethod{AuthMethodOktaSaml, AuthMethodAuth0Saml, AuthMethodOidc, AuthMethodLdap} {
		if refusal := enforced.RefusalFor(method, root); refusal != nil {
			t.Fatalf("%s should pass, got %+v", method, refusal)
		}
		if refusal := enforced.RefusalFor(method, uuid.Nil); refusal != nil {
			t.Fatalf("%s without the claim is judged on the method alone, got %+v", method, refusal)
		}
		if refusal := enforced.RefusalFor(method, uuid.New()); refusal == nil || refusal.Name != ForeignSsoSessionErrorName {
			t.Fatalf("%s from another organization's provider should be refused, got %+v", method, refusal)
		}
	}
}

func TestDelegatedOAuthScopes(t *testing.T) {
	narrowed := &Identity{Actor: ActorTypeUser, OAuthClientID: "oauth_client_e2e", OAuthScopes: []string{}}
	if scopes, ok := narrowed.DelegatedOAuthScopes(); !ok || scopes == nil || len(scopes) != 0 {
		t.Fatalf("a narrowed token carries its scopes, even an empty list, got %v, %v", scopes, ok)
	}
	if _, ok := (&Identity{Actor: ActorTypeUser, OAuthClientID: "oauth_client_e2e"}).DelegatedOAuthScopes(); ok {
		t.Fatal("a fully delegated token keeps the user's whole reach")
	}
	if _, ok := (&Identity{Actor: ActorTypeUser, OAuthScopes: []string{"secrets:read"}}).DelegatedOAuthScopes(); ok {
		t.Fatal("a first-party session has no OAuth delegation")
	}
}

func TestInvitingOrgID(t *testing.T) {
	if got := InvitingOrgID([]string{"org-a", "org-b"}, "org-b"); got != "org-b" {
		t.Fatalf("got %q, want the organization the token was issued for", got)
	}
	if got := InvitingOrgID([]string{"org-a"}, "org-b"); got != "" {
		t.Fatalf("an invitation that is gone attributes nothing, got %q", got)
	}
	if got := InvitingOrgID([]string{"org-a"}, ""); got != "" {
		t.Fatalf("got %q, want nothing without an invited organization", got)
	}
}
