package apiauth

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type fakeOrgPolicies struct {
	policy      *auth.SsoPolicy
	canBypass   bool
	policyReads int
	bypassReads int
}

func (f *fakeOrgPolicies) FindSsoPolicy(context.Context, uuid.UUID) (*auth.SsoPolicy, error) {
	f.policyReads++
	return f.policy, nil
}

func (f *fakeOrgPolicies) CanBypassSso(context.Context, uuid.UUID, uuid.UUID) (bool, error) {
	f.bypassReads++
	return f.canBypass, nil
}

type fakeBlocklist struct {
	blockedOrg  string
	blockedUser string
	asked       [][]string
}

func (f *fakeBlocklist) FindBlock(orgIDs []string, userID, _ string) *BlockMatch {
	f.asked = append(f.asked, orgIDs)
	if userID != "" && userID == f.blockedUser {
		return &BlockMatch{Scope: BlockScopeUser, Message: "Your account is blocked."}
	}
	for _, orgID := range orgIDs {
		if orgID == f.blockedOrg {
			return &BlockMatch{Scope: BlockScopeOrganization, Message: "This organization is blocked."}
		}
	}
	return nil
}

func wantAuthError(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var domainErr *errutil.Error
	if !errors.As(err, &domainErr) || domainErr.Status != status || domainErr.Name != name || (message != "" && domainErr.Message != message) {
		t.Fatalf("got %v, want %d %s %q", err, status, name, message)
	}
}

func userSession(method auth.ActorAuthMethod) *auth.Identity {
	orgID := uuid.New()
	return &auth.Identity{
		AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID, RootOrgID: orgID,
		AuthMethod: method, Email: "dev@example.com",
	}
}

func TestCheckActor_UserSessionWithoutAuthMethod(t *testing.T) {
	a := newRouteAuthenticator(nil)
	a.SetOrgPolicyStore(&fakeOrgPolicies{})

	wantAuthError(t, a.checkActor(t.Context(), userSession(""), ActorChecks{}), 401, "No auth method defined", "")

	orgless := userSession("")
	orgless.OrgID = uuid.Nil
	if err := a.checkActor(t.Context(), orgless, ActorChecks{}); err != nil {
		t.Fatalf("a session that has not picked an organization is not held to a sign-in policy, got %v", err)
	}
}

func TestCheckActor_SsoPolicy(t *testing.T) {
	enforced := &auth.SsoPolicy{RootOrgID: uuid.New(), AuthEnforced: true}
	const ssoRequired = "Organization authentication is enforced. Cannot access org-scoped resource. Login with your organization's SSO to access this resource."

	policies := &fakeOrgPolicies{policy: enforced}
	a := newRouteAuthenticator(nil)
	a.SetOrgPolicyStore(policies)

	wantAuthError(t, a.checkActor(t.Context(), userSession(auth.AuthMethodEmail), ActorChecks{}), 401, "OrgSsoRequired", ssoRequired)
	if policies.bypassReads != 0 {
		t.Fatal("the bypass is not looked up when the organization does not allow one")
	}
	if err := a.checkActor(t.Context(), userSession(auth.AuthMethodOktaSaml), ActorChecks{}); err != nil {
		t.Fatalf("a SAML session satisfies enforcement, got %v", err)
	}
	if err := a.checkActor(t.Context(), userSession(auth.AuthMethodEmail), ActorChecks{SkipOrgSsoCheck: true}); err != nil {
		t.Fatalf("a route that skips the check admits the session, got %v", err)
	}

	foreign := userSession(auth.AuthMethodOidc)
	foreign.SessionRootOrgID = uuid.New()
	wantAuthError(t, a.checkActor(t.Context(), foreign, ActorChecks{}), 401, "ForeignSsoSession",
		"This organization requires its own SSO. Your session was issued by another organization's identity provider; log in again through this organization's SSO.")
	own := userSession(auth.AuthMethodOidc)
	own.SessionRootOrgID = enforced.RootOrgID
	if err := a.checkActor(t.Context(), own, ActorChecks{}); err != nil {
		t.Fatalf("a session from the organization's own provider passes, got %v", err)
	}

	machine := &auth.Identity{AuthMode: auth.AuthModeIdentityAccessToken, Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: uuid.New()}
	reads := policies.policyReads
	if err := a.checkActor(t.Context(), machine, ActorChecks{}); err != nil || policies.policyReads != reads {
		t.Fatalf("the sign-in policy applies to users only, got %v", err)
	}
}

func TestCheckActor_SsoBypass(t *testing.T) {
	policies := &fakeOrgPolicies{policy: &auth.SsoPolicy{RootOrgID: uuid.New(), GoogleSsoAuthEnforced: true, AllowsBypass: true}}
	a := newRouteAuthenticator(nil)
	a.SetOrgPolicyStore(policies)

	wantAuthError(t, a.checkActor(t.Context(), userSession(auth.AuthMethodOktaSaml), ActorChecks{}), 401, "OrgSsoRequired",
		"Organization authentication is enforced. Cannot access org-scoped resource. Login with Google SSO to access this resource.")

	policies.canBypass = true
	if err := a.checkActor(t.Context(), userSession(auth.AuthMethodEmail), ActorChecks{}); err != nil {
		t.Fatalf("a user whose roles grant the bypass is let in, got %v", err)
	}
	reads := policies.bypassReads
	if err := a.checkActor(t.Context(), userSession(auth.AuthMethodGoogle), ActorChecks{}); err != nil || policies.bypassReads != reads {
		t.Fatalf("the bypass is only looked up on a refusal, got %v", err)
	}
}

func TestCheckActor_Blocklist(t *testing.T) {
	a := newRouteAuthenticator(nil)
	a.SetOrgPolicyStore(&fakeOrgPolicies{})
	session := userSession(auth.AuthMethodEmail)

	if err := a.checkActor(t.Context(), session, ActorChecks{}); err != nil {
		t.Fatalf("nothing is blocked without a blocklist, got %v", err)
	}

	blocklist := &fakeBlocklist{blockedOrg: session.OrgID.String()}
	a.SetBlocklist(blocklist)
	wantAuthError(t, a.checkActor(t.Context(), session, ActorChecks{}), 403, "OrganizationBlocked", "This organization is blocked.")
	if err := a.checkActor(t.Context(), session, ActorChecks{SkipOrgBlocklistCheck: true}); err != nil {
		t.Fatalf("a route that skips the organization check admits the session, got %v", err)
	}

	blocklist.blockedUser = session.ActorID.String()
	wantAuthError(t, a.checkActor(t.Context(), session, ActorChecks{SkipOrgBlocklistCheck: true}), 403, "AccountBlocked", "Your account is blocked.")

	orgless := userSession(auth.AuthMethodEmail)
	orgless.OrgID, orgless.ActorID = uuid.Nil, session.ActorID
	wantAuthError(t, a.checkActor(t.Context(), orgless, ActorChecks{}), 403, "AccountBlocked", "Your account is blocked.")
	if last := blocklist.asked[len(blocklist.asked)-1]; len(last) != 0 {
		t.Fatalf("an organization-less session is checked without organization ids, got %v", last)
	}
}

func TestGrantsSsoBypass(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	past, future := now.Add(-time.Hour), now.Add(time.Hour)
	custom := func(permissions string) orgRoleGrant {
		return orgRoleGrant{Role: "custom", CustomPermissions: &permissions}
	}
	cases := map[string]struct {
		grants []orgRoleGrant
		want   bool
	}{
		"no roles":               {nil, false},
		"member":                 {[]orgRoleGrant{{Role: "member"}}, false},
		"admin":                  {[]orgRoleGrant{{Role: "admin"}}, true},
		"expired temporary":      {[]orgRoleGrant{{Role: "admin", IsTemporary: true, TemporaryAccessEndTime: &past}}, false},
		"live temporary":         {[]orgRoleGrant{{Role: "admin", IsTemporary: true, TemporaryAccessEndTime: &future}}, true},
		"custom role with it":    {[]orgRoleGrant{custom(`[["bypass-sso-enforcement","sso"]]`)}, true},
		"custom role without it": {[]orgRoleGrant{custom(`[["read,edit","sso"]]`)}, false},
		"custom role forbids it": {[]orgRoleGrant{{Role: "admin"}, custom(`[["bypass-sso-enforcement","sso",0,1]]`)}, false},
		"unreadable custom role": {[]orgRoleGrant{custom(`not json`)}, false},
	}
	for name, tc := range cases {
		if got := grantsSsoBypass(tc.grants, now); got != tc.want {
			t.Errorf("%s: got %v, want %v", name, got, tc.want)
		}
	}
}
