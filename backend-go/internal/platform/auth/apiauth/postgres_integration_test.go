//go:build integration

package apiauth

import (
	"log/slog"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
)

func insertReturningID(t *testing.T, db pg.DB, query string, args ...any) string {
	t.Helper()
	var id string
	if err := db.Primary().QueryRow(t.Context(), query, args...).Scan(&id); err != nil {
		t.Fatalf("%s: %v", query, err)
	}
	return id
}

func TestPostgresResourceTokenStore_Lookups(t *testing.T) {
	db := pgtest.New(t)
	store := NewPostgresResourceTokenStore(db)
	ctx := t.Context()
	orgID := pgtest.NewOrg(t, db)
	projectID := pgtest.NewProject(t, db)
	missing := uuid.NewString()
	suffix := uuid.NewString()[:8]

	scimID := insertReturningID(t, db, `INSERT INTO scim_tokens (description, "orgId", "ttlDays") VALUES ('ci', $1, 30) RETURNING id::text`, orgID)
	scim, err := store.FindScimToken(ctx, scimID)
	if err != nil || scim == nil || scim.OrgID != orgID || scim.TTLDays != 30 || scim.CreatedAt.IsZero() {
		t.Fatalf("FindScimToken = %+v, %v", scim, err)
	}
	if scim, err := store.FindScimToken(ctx, missing); err != nil || scim != nil {
		t.Fatalf("a missing SCIM token is (nil, nil), got %+v, %v", scim, err)
	}

	gatewayID := insertReturningID(t, db, `INSERT INTO gateways_v2 ("orgId", name, "tokenVersion") VALUES ($1, $2, 3) RETURNING id::text`, orgID, "gw-"+suffix)
	gateway, err := store.FindGateway(ctx, gatewayID)
	if err != nil || gateway == nil || gateway.OrgID != orgID || gateway.TokenVersion != 3 {
		t.Fatalf("FindGateway = %+v, %v", gateway, err)
	}
	if gateway, err := store.FindGateway(ctx, missing); err != nil || gateway != nil {
		t.Fatalf("a missing gateway is (nil, nil), got %+v, %v", gateway, err)
	}
	if gateway, err := store.FindGateway(ctx, "not-a-uuid"); err != nil || gateway != nil {
		t.Fatalf("an id that is not a uuid is (nil, nil), got %+v, %v", gateway, err)
	}

	orgRelayID := insertReturningID(t, db, `INSERT INTO relays ("orgId", name, host, "tokenVersion") VALUES ($1, $2, 'relay.example.com', 2) RETURNING id::text`, orgID, "relay-"+suffix)
	instanceRelayID := insertReturningID(t, db, `INSERT INTO relays (name, host) VALUES ($1, 'relay.example.com') RETURNING id::text`, "instance-"+suffix)
	if relay, err := store.FindRelay(ctx, orgRelayID); err != nil || relay == nil || relay.OrgID != orgID || relay.TokenVersion != 2 {
		t.Fatalf("FindRelay(org) = %+v, %v", relay, err)
	}
	if relay, err := store.FindRelay(ctx, instanceRelayID); err != nil || relay == nil || relay.OrgID != "" {
		t.Fatalf("an instance relay has no organization, got %+v, %v", relay, err)
	}

	kmipID := insertReturningID(t, db, `INSERT INTO kmip_servers ("orgId", name) VALUES ($1, $2) RETURNING id::text`, orgID, "kmip-"+suffix)
	if kmip, err := store.FindKmipServer(ctx, kmipID, orgID); err != nil || kmip == nil || kmip.OrgID != orgID {
		t.Fatalf("FindKmipServer = %+v, %v", kmip, err)
	}
	if kmip, err := store.FindKmipServer(ctx, kmipID, pgtest.NewOrg(t, db)); err != nil || kmip != nil {
		t.Fatalf("a KMIP server of another organization is (nil, nil), got %+v, %v", kmip, err)
	}

	proxyID := insertReturningID(t, db, `INSERT INTO agent_vault_proxies ("projectId", name, type, hosting, "tokenVersion") VALUES ($1, $2, 'proxy', 'self-hosted', 4) RETURNING id::text`, projectID, "proxy-"+suffix)
	managedID := insertReturningID(t, db, `INSERT INTO agent_vault_proxies ("projectId", name, type, hosting) VALUES ($1, $2, 'mcp-gateway', 'managed') RETURNING id::text`, projectID, "managed-"+suffix)
	proxy, err := store.FindAgentVaultProxy(ctx, proxyID)
	if err != nil || proxy == nil || proxy.OrgID == "" || proxy.TokenVersion != 4 {
		t.Fatalf("FindAgentVaultProxy = %+v, %v", proxy, err)
	}
	if managed, err := store.FindAgentVaultProxy(ctx, managedID); err != nil || managed != nil {
		t.Fatalf("a managed MCP gateway never authenticates with a proxy token, got %+v, %v", managed, err)
	}
}

func TestPostgresOrgPolicyStore(t *testing.T) {
	db := pgtest.New(t)
	store := NewPostgresOrgPolicyStore(db)
	ctx := t.Context()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Primary().Exec(ctx, query, args...); err != nil {
			t.Fatalf("%s: %v", query, err)
		}
	}

	rootID, subID := pgtest.NewOrg(t, db), pgtest.NewOrg(t, db)
	exec(`UPDATE organizations SET "authEnforced" = true, "bypassOrgAuthEnabled" = true WHERE id = $1`, rootID)
	exec(`UPDATE organizations SET "rootOrgId" = $1, "parentOrgId" = $1 WHERE id = $2`, rootID, subID)

	for _, orgID := range []string{rootID, subID} {
		policy, err := store.FindSsoPolicy(ctx, uuid.MustParse(orgID))
		if err != nil || policy == nil || policy.RootOrgID.String() != rootID || !policy.AuthEnforced || policy.GoogleSsoAuthEnforced || !policy.AllowsBypass {
			t.Fatalf("FindSsoPolicy(%s) = %+v, %v; want the root's policy", orgID, policy, err)
		}
	}
	if policy, err := store.FindSsoPolicy(ctx, uuid.New()); err != nil || policy != nil {
		t.Fatalf("a missing organization is (nil, nil), got %+v, %v", policy, err)
	}

	newUser := func() uuid.UUID {
		return uuid.MustParse(insertReturningID(t, db, `INSERT INTO users (username) VALUES ($1) RETURNING id::text`, "user-"+uuid.NewString()))
	}
	join := func(userID uuid.UUID, role string, customRoleID *string) {
		membershipID := insertReturningID(t, db, `INSERT INTO memberships (scope, "scopeOrgId", "actorUserId") VALUES ('organization', $1, $2) RETURNING id::text`, rootID, userID)
		exec(`INSERT INTO membership_roles (role, "membershipId", "customRoleId") VALUES ($1, $2, $3)`, role, membershipID, customRoleID)
	}
	canBypass := func(userID uuid.UUID) bool {
		t.Helper()
		allowed, err := store.CanBypassSso(ctx, userID, uuid.MustParse(rootID))
		if err != nil {
			t.Fatalf("CanBypassSso: %v", err)
		}
		return allowed
	}

	admin, member, custom, outsider := newUser(), newUser(), newUser(), newUser()
	join(admin, "admin", nil)
	join(member, "member", nil)
	customRoleID := insertReturningID(t, db, `INSERT INTO roles (name, slug, permissions, "orgId") VALUES ('Break glass', $1, '[["bypass-sso-enforcement","sso"]]'::jsonb, $2) RETURNING id::text`, "break-glass-"+uuid.NewString()[:8], rootID)
	join(custom, "custom", &customRoleID)

	if !canBypass(admin) || canBypass(member) || !canBypass(custom) || canBypass(outsider) {
		t.Fatalf("bypass: admin=%v member=%v custom=%v outsider=%v; want true false true false", canBypass(admin), canBypass(member), canBypass(custom), canBypass(outsider))
	}
}

func TestActorScope_OutsideARequest(t *testing.T) {
	db := pgtest.New(t)
	ctx := t.Context()
	authenticator := NewApiAuthenticator(slog.New(slog.DiscardHandler), db, "secret", nil, nil, nil)

	rootID, subID := uuid.MustParse(pgtest.NewOrg(t, db)), uuid.MustParse(pgtest.NewOrg(t, db))
	if _, err := db.Primary().Exec(ctx, `UPDATE organizations SET "rootOrgId" = $1, "parentOrgId" = $1 WHERE id = $2`, rootID, subID); err != nil {
		t.Fatal(err)
	}
	userID := uuid.MustParse(insertReturningID(t, db, `INSERT INTO users (username) VALUES ($1) RETURNING id::text`, "user-"+uuid.NewString()))
	session := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: userID, AuthMethod: auth.AuthMethodEmail}

	scoped, err := authenticator.ForPrincipal(ctx, session, subID)
	if err != nil || scoped.OrgID != subID || scoped.RootOrgID != rootID || scoped.ParentOrgID != rootID || scoped.ActorID != userID {
		t.Fatalf("ForPrincipal = %+v, %v; want the session scoped to the sub-organization", scoped, err)
	}
	if session.OrgID != uuid.Nil {
		t.Fatal("ForPrincipal must not scope the principal it was given")
	}

	missing := uuid.New()
	_, err = authenticator.ForPrincipal(ctx, session, missing)
	wantAuthError(t, err, 404, "NotFound", "Organization with ID '"+missing.String()+"' not found")

	system, err := authenticator.System(ctx, rootID)
	if err != nil || system.Actor != auth.ActorTypePlatform || system.OrgID != rootID || system.RootOrgID != rootID {
		t.Fatalf("System = %+v, %v; want the platform scoped to the organization", system, err)
	}

	if _, err := authenticator.ForSession(ctx, session, subID); err != nil {
		t.Fatalf("ForSession without enforcement: %v", err)
	}
	if _, err := db.Primary().Exec(ctx, `UPDATE organizations SET "authEnforced" = true WHERE id = $1`, rootID); err != nil {
		t.Fatal(err)
	}
	_, err = authenticator.ForSession(ctx, session, subID)
	wantAuthError(t, err, 403, "ForbiddenError", "Organization authentication is enforced. Cannot access org-scoped resource. Login with your organization's SSO to access this resource.")

	foreign := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: userID, AuthMethod: auth.AuthMethodOidc, SessionRootOrgID: uuid.New()}
	_, err = authenticator.ForSession(ctx, foreign, subID)
	wantAuthError(t, err, 403, auth.ForeignSsoSessionErrorName, "")

	// The sign-in policy is about user sessions; the platform and identities are never held to it.
	if _, err := authenticator.ForSession(ctx, auth.PlatformIdentity(), subID); err != nil {
		t.Fatalf("ForSession for a non-user: %v", err)
	}
}
