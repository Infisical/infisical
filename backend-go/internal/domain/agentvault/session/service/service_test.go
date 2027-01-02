package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/session/models"
	"github.com/infisical/api/internal/domain/agentvault/session/service"
	sessiontest "github.com/infisical/api/internal/domain/agentvault/session/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var (
	memberActions = service.Actions{service.ActionRead: true, service.ActionCreate: true, service.ActionEdit: true, service.ActionRevoke: true}
	adminActions  = service.Actions{service.ActionRead: true, service.ActionCreate: true, service.ActionEdit: true,
		service.ActionRevoke: true, service.ActionReadAny: true, service.ActionEditAny: true, service.ActionRevokeAny: true}
	now = time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)
)

type fakes struct {
	store      *sessiontest.FakeStore
	actions    service.Actions
	orgID      string
	users      map[uuid.UUID]*service.OwnerUser
	marked     []uuid.UUID
	endedLinks []string
}

func (f *fakes) SessionActions(context.Context, *auth.Identity, string) (service.Actions, error) {
	return f.actions, nil
}
func (f *fakes) ResolveFromSession(context.Context, *auth.Identity, uuid.UUID) (string, error) {
	return projectID, nil
}
func (f *fakes) OrgOf(context.Context, string) (string, error) { return f.orgID, nil }
func (f *fakes) FindUser(_ context.Context, id uuid.UUID) (*service.OwnerUser, error) {
	return f.users[id], nil
}
func (f *fakes) MarkManagedMcpRevoked(_ context.Context, id uuid.UUID) error {
	f.marked = append(f.marked, id)
	return nil
}
func (f *fakes) EndSignIn(_ context.Context, tokenSessionID, _ string) error {
	f.endedLinks = append(f.endedLinks, tokenSessionID)
	return nil
}

const projectID = "project-1"

func setup(t *testing.T) (*service.Service, *fakes) {
	t.Helper()
	f := &fakes{store: sessiontest.NewFakeStore(), actions: memberActions, orgID: uuid.NewString(), users: map[uuid.UUID]*service.OwnerUser{}}
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Tx:       pgtx.NewInMemoryRunner(service.Stores{Sessions: f.store}, f.store.Snapshot),
		Sessions: f.store, Projects: f, Permission: f, Users: f, AppSignIns: f,
		Now: func() time.Time { return now },
	})
	return svc, f
}

func userActor() *auth.Identity {
	return &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
}

func addUserSession(f *fakes, userID uuid.UUID, edit func(*sessiontest.Seed)) sessiontest.Seed {
	email := "owner@example.com"
	actorType := string(models.MemberTypeUser)
	seed := sessiontest.Seed{
		Record: models.Record{ID: uuid.New(), ProjectID: projectID, UserID: &userID, ActorType: &actorType,
			ActorName: "Owner", ActorEmail: &email, Source: models.SourceToken, CreatedAt: now.Add(-time.Hour)},
		TokenHash:     models.HashToken("agv_" + uuid.NewString()),
		Metadata:      []models.MetadataEntry{{Key: "team", Value: "infra"}},
		InlineSecrets: 2,
	}
	if edit != nil {
		edit(&seed)
	}
	f.store.Add(seed)
	return seed
}

func stored(t *testing.T, f *fakes, id uuid.UUID) *models.Session {
	t.Helper()
	s, err := f.store.FindByID(t.Context(), projectID, id, pgtx.Primary)
	if err != nil || s == nil {
		t.Fatalf("FindByID = %v, %v", s, err)
	}
	return s
}

func wantError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || (message != "" && e.Message != message) {
		t.Fatalf("err = %v, want %d %q", err, status, message)
	}
}

func TestRevoke_OwnSession(t *testing.T) {
	svc, f := setup(t)
	actor := userActor()
	seed := addUserSession(f, actor.ActorID, nil)

	got, err := svc.Revoke(t.Context(), actor, projectID, seed.Record.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !got.RevokedNow || got.Listing.Session.RevokedAt() == nil || !got.Listing.Session.RevokedAt().Equal(now) {
		t.Fatalf("revoked = %+v", got)
	}
	if got.Listing.Session.Status(now) != models.StatusRevoked || len(got.Metadata) != 1 {
		t.Fatalf("listing = %+v", got)
	}
	if f.store.InlineSecrets(seed.Record.ID) != 0 {
		t.Fatal("inline secrets were kept")
	}
	if len(f.marked) != 0 {
		t.Fatal("a token session was marked for the MCP gateway")
	}

	again, err := svc.Revoke(t.Context(), actor, projectID, seed.Record.ID)
	if err != nil || again.RevokedNow || !again.Listing.Session.RevokedAt().Equal(now) {
		t.Fatalf("second revoke = %+v, %v", again, err)
	}
}

func TestRevoke_OtherActorsSessionReadsAsMissing(t *testing.T) {
	svc, f := setup(t)
	seed := addUserSession(f, uuid.New(), nil)

	_, err := svc.Revoke(t.Context(), userActor(), projectID, seed.Record.ID)
	wantError(t, err, 404, "Session with ID '"+seed.Record.ID.String()+"' not found")
	if stored(t, f, seed.Record.ID).RevokedAt() != nil || f.store.InlineSecrets(seed.Record.ID) != 2 {
		t.Fatal("a refused revoke changed the session")
	}

	f.actions = adminActions
	got, err := svc.Revoke(t.Context(), userActor(), projectID, seed.Record.ID)
	if err != nil || !got.RevokedNow {
		t.Fatalf("admin revoke = %+v, %v", got, err)
	}
}

func TestRevoke_WithoutRevokeActionIsForbidden(t *testing.T) {
	svc, f := setup(t)
	actor := userActor()
	seed := addUserSession(f, actor.ActorID, nil)
	f.actions = service.Actions{service.ActionRead: true}

	_, err := svc.Revoke(t.Context(), actor, projectID, seed.Record.ID)
	wantError(t, err, 403, "")
	if stored(t, f, seed.Record.ID).RevokedAt() != nil || f.store.InlineSecrets(seed.Record.ID) != 2 {
		t.Fatal("a refused revoke changed the session")
	}
}

func TestRevoke_AppSessionEndsItsSignIn(t *testing.T) {
	svc, f := setup(t)
	actor := userActor()
	link := uuid.New()
	clientID := "https://claude.ai/oauth/mcp-oauth-client-metadata"
	seed := addUserSession(f, actor.ActorID, func(s *sessiontest.Seed) {
		s.Record.Source, s.Record.OauthTokenSessionID, s.Record.OauthClientID = models.SourceApp, &link, &clientID
	})

	got, err := svc.Revoke(t.Context(), actor, projectID, seed.Record.ID)
	if err != nil || !got.RevokedNow {
		t.Fatalf("revoke = %+v, %v", got, err)
	}
	if len(f.marked) != 1 || f.marked[0] != seed.Record.ID || len(f.endedLinks) != 1 || f.endedLinks[0] != link.String() {
		t.Fatalf("marked = %v, ended = %v", f.marked, f.endedLinks)
	}
	client := got.Listing.Session.Client()
	if client == nil || client.Key == nil || *client.Key != models.KnownMcpAppClaude || *client.Host != "claude.ai" {
		t.Fatalf("client = %+v", client)
	}
}

func TestRevoke_OrphanedSessionIsReportedNotWritten(t *testing.T) {
	svc, f := setup(t)
	actor := userActor()
	name := "Deleted User"
	seed := addUserSession(f, actor.ActorID, func(s *sessiontest.Seed) { s.Record.OnBehalfOfUserName = &name })

	got, err := svc.Revoke(t.Context(), actor, projectID, seed.Record.ID)
	if err != nil || got.RevokedNow || got.Listing.Session.RevokedAt() != nil {
		t.Fatalf("revoke = %+v, %v", got, err)
	}
	if got.Listing.Session.Status(now) != models.StatusRevoked {
		t.Fatal("an orphaned session does not read as revoked")
	}
	if f.store.InlineSecrets(seed.Record.ID) != 0 {
		t.Fatal("an orphaned session kept its inline secrets")
	}
}

func TestRevokeWithToken(t *testing.T) {
	svc, f := setup(t)
	userID := uuid.New()
	token := "agv_" + uuid.NewString()
	seed := addUserSession(f, userID, func(s *sessiontest.Seed) { s.TokenHash = models.HashToken(token) })
	email := "live@example.com"
	f.users[userID] = &service.OwnerUser{Username: "live", Email: &email}

	got, err := svc.RevokeWithToken(t.Context(), token)
	if err != nil || !got.RevokedNow || !got.Session.RevokedAt().Equal(now) || got.OrgID != f.orgID {
		t.Fatalf("revoke = %+v, %v", got, err)
	}
	if got.OwnerUser == nil || got.OwnerUser.Username != "live" || got.Audit.SessionOwner != "owner@example.com" {
		t.Fatalf("owner = %+v, audit = %+v", got.OwnerUser, got.Audit)
	}
	if f.store.InlineSecrets(seed.Record.ID) != 0 {
		t.Fatal("inline secrets were kept")
	}

	again, err := svc.RevokeWithToken(t.Context(), token)
	if err != nil || again.RevokedNow || !again.Session.RevokedAt().Equal(now) {
		t.Fatalf("second revoke = %+v, %v", again, err)
	}
}

func TestRevokeWithToken_OwnerGoneUsesSnapshot(t *testing.T) {
	svc, f := setup(t)
	token := "agv_" + uuid.NewString()
	addUserSession(f, uuid.New(), func(s *sessiontest.Seed) { s.TokenHash = models.HashToken(token) })

	got, err := svc.RevokeWithToken(t.Context(), token)
	if err != nil || got.OwnerUser == nil || got.OwnerUser.Username != "owner@example.com" {
		t.Fatalf("revoke = %+v, %v", got, err)
	}
}

func TestRevokeWithToken_Rejections(t *testing.T) {
	svc, f := setup(t)
	token := "agv_" + uuid.NewString()
	seed := addUserSession(f, uuid.New(), func(s *sessiontest.Seed) { s.TokenHash = models.HashToken(token) })

	_, err := svc.RevokeWithToken(t.Context(), "agv_unknown")
	wantError(t, err, 401, "This Agent Vault session token is not valid")

	f.orgID = ""
	_, err = svc.RevokeWithToken(t.Context(), token)
	wantError(t, err, 401, "This Agent Vault session token is not valid")
	if stored(t, f, seed.Record.ID).RevokedAt() != nil || f.store.InlineSecrets(seed.Record.ID) != 2 {
		t.Fatal("a refused revoke changed the session")
	}
}
