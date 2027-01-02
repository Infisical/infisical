package pamsessiontest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/store"
)

// Fixtures creates the rows sessions point at: real rows for Postgres, registrations for the fake.
type Fixtures struct {
	// NewProject returns a PAM project in a new root org.
	NewProject func(t *testing.T) (projectID string, rootOrgID uuid.UUID)
	// NewAccount returns an account in a new folder of the project whose recordings land in Postgres.
	NewAccount func(t *testing.T, projectID string) (accountID, folderID uuid.UUID)
	NewGateway func(t *testing.T, orgID uuid.UUID) (gatewayID uuid.UUID, name string)
	NewUser    func(t *testing.T) uuid.UUID
}

type sessionSpec struct {
	project   string
	account   uuid.UUID
	user      uuid.UUID
	gateway   *uuid.UUID
	method    models.AccessMethod
	expiresIn time.Duration
	name      string
}

func create(t *testing.T, s store.Store, spec sessionSpec) *models.Session {
	t.Helper()
	if spec.method == "" {
		spec.method = models.AccessMethodCLI
	}
	if spec.expiresIn == 0 {
		spec.expiresIn = time.Hour
	}
	if spec.name == "" {
		spec.name = "account"
	}
	folder := "folder-" + spec.name
	in := models.NewInput{
		ProjectID: spec.project, AccountID: spec.account, AccountType: "postgres", AccountName: spec.name,
		FolderName: &folder, Owner: models.Owner{Kind: models.OwnerUser, ID: spec.user},
		ActorName: "Jane " + spec.name, ActorEmail: "jane@example.com", ActorIP: "127.0.0.1", ActorUserAgent: "test",
		AccessMethod: spec.method, ExpiresAt: time.Now().Add(spec.expiresIn), GatewayID: spec.gateway,
	}
	session := models.NewGatewaySession(in)
	if spec.gateway == nil {
		session = models.NewDirectSession(in, time.Now())
	}
	created, err := s.Create(t.Context(), session)
	if err != nil {
		t.Fatal(err)
	}
	return created
}

// RunStoreContract is the behaviour every store.Store and store.ChunkStore pair must have.
func RunStoreContract(t *testing.T, s store.Store, chunks store.ChunkStore, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find by id with the gateway name", func(t *testing.T) {
		project, org := fx.NewProject(t)
		account, _ := fx.NewAccount(t, project)
		gateway, gatewayName := fx.NewGateway(t, org)
		user := fx.NewUser(t)
		created := create(t, s, sessionSpec{project: project, account: account, user: user, gateway: &gateway})
		rec := created.Record()
		if rec.Status != models.StatusStarting || rec.CreatedAt.IsZero() || rec.UserID == nil || *rec.UserID != user || rec.IdentityID != nil {
			t.Fatalf("unexpected created session: %+v", rec)
		}
		found, err := s.FindByID(ctx, rec.ID)
		if err != nil || found == nil || found.Session.ID() != rec.ID || found.GatewayName == nil || *found.GatewayName != gatewayName {
			t.Fatalf("FindByID: %+v %v", found, err)
		}
		primary, err := s.FindByIDFromPrimary(ctx, rec.ID)
		if err != nil || primary == nil || primary.ID() != rec.ID {
			t.Fatalf("FindByIDFromPrimary: %+v %v", primary, err)
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		if got, err := s.FindByID(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if got, err := s.FindByIDFromPrimary(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("FindByIDFromPrimary: %+v %v", got, err)
		}
		for name, move := range map[string]func() (*models.Session, error){
			"Activate":  func() (*models.Session, error) { return s.Activate(ctx, uuid.New()) },
			"End":       func() (*models.Session, error) { return s.End(ctx, uuid.New()) },
			"Terminate": func() (*models.Session, error) { return s.Terminate(ctx, uuid.New()) },
		} {
			if got, err := move(); got != nil || err != nil {
				t.Fatalf("%s: %+v %v", name, got, err)
			}
		}
		if _, found, err := s.ClaimRecordingSecrets(ctx, uuid.New(), []byte("k"), []byte("h")); found || err != nil {
			t.Fatalf("ClaimRecordingSecrets: %v %v", found, err)
		}
		if got, err := chunks.FindByIndex(ctx, uuid.New(), 0); got != nil || err != nil {
			t.Fatalf("FindByIndex: %+v %v", got, err)
		}
	})

	t.Run("Delete removes only the named session", func(t *testing.T) {
		project, org := fx.NewProject(t)
		account, _ := fx.NewAccount(t, project)
		gateway, _ := fx.NewGateway(t, org)
		doomed := create(t, s, sessionSpec{project: project, account: account, user: fx.NewUser(t), gateway: &gateway})
		kept := create(t, s, sessionSpec{project: project, account: account, user: fx.NewUser(t), gateway: &gateway})
		if err := s.Delete(ctx, doomed.ID()); err != nil {
			t.Fatalf("Delete: %v", err)
		}
		if got, err := s.FindByID(ctx, doomed.ID()); got != nil || err != nil {
			t.Fatalf("FindByID after Delete: %+v %v", got, err)
		}
		if got, err := s.FindByID(ctx, kept.ID()); got == nil || err != nil {
			t.Fatalf("other session: %+v %v", got, err)
		}
		if err := s.Delete(ctx, uuid.New()); err != nil {
			t.Fatalf("Delete missing: %v", err)
		}
	})

	t.Run("status moves apply once and only to live sessions", func(t *testing.T) {
		project, org := fx.NewProject(t)
		account, _ := fx.NewAccount(t, project)
		gateway, _ := fx.NewGateway(t, org)
		session := create(t, s, sessionSpec{project: project, account: account, user: fx.NewUser(t), gateway: &gateway})
		active, err := s.Activate(ctx, session.ID())
		if err != nil || active == nil || active.Status() != models.StatusActive || active.Record().StartedAt == nil {
			t.Fatalf("Activate: %+v %v", active, err)
		}
		if again, err := s.Activate(ctx, session.ID()); again != nil || err != nil {
			t.Fatalf("second Activate: %+v %v", again, err)
		}
		ended, err := s.End(ctx, session.ID())
		if err != nil || ended == nil || ended.Status() != models.StatusEnded || ended.Record().EndedAt == nil {
			t.Fatalf("End: %+v %v", ended, err)
		}
		if got, err := s.Terminate(ctx, session.ID()); got != nil || err != nil {
			t.Fatalf("Terminate after End: %+v %v", got, err)
		}
		other := create(t, s, sessionSpec{project: project, account: account, user: fx.NewUser(t), gateway: &gateway})
		terminated, err := s.Terminate(ctx, other.ID())
		if err != nil || terminated == nil || terminated.Status() != models.StatusTerminated {
			t.Fatalf("Terminate: %+v %v", terminated, err)
		}
	})

	t.Run("recording secrets are claimed once", func(t *testing.T) {
		project, org := fx.NewProject(t)
		account, _ := fx.NewAccount(t, project)
		gateway, _ := fx.NewGateway(t, org)
		session := create(t, s, sessionSpec{project: project, account: account, user: fx.NewUser(t), gateway: &gateway})
		stored, found, err := s.ClaimRecordingSecrets(ctx, session.ID(), []byte("first-key"), []byte("first-hash"))
		if err != nil || !found || string(stored) != "first-key" {
			t.Fatalf("first claim: %q %v %v", stored, found, err)
		}
		stored, found, err = s.ClaimRecordingSecrets(ctx, session.ID(), []byte("second-key"), []byte("second-hash"))
		if err != nil || !found || string(stored) != "first-key" {
			t.Fatalf("second claim: %q %v %v", stored, found, err)
		}
		after, _ := s.FindByIDFromPrimary(ctx, session.ID())
		if string(after.UploadTokenHash()) != "first-hash" {
			t.Fatalf("upload token hash replaced: %q", after.UploadTokenHash())
		}
	})

	t.Run("list is scoped to visible folders and accounts, newest first, filtered and paged", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		otherProject, _ := fx.NewProject(t)
		inFolder, folder := fx.NewAccount(t, project)
		direct, _ := fx.NewAccount(t, project)
		hidden, _ := fx.NewAccount(t, project)
		user := fx.NewUser(t)
		first := create(t, s, sessionSpec{project: project, account: inFolder, user: user, name: "alpha"})
		second := create(t, s, sessionSpec{project: project, account: direct, user: user, name: "beta"})
		create(t, s, sessionSpec{project: project, account: hidden, user: user, name: "gamma"})
		otherAccount, _ := fx.NewAccount(t, otherProject)
		create(t, s, sessionSpec{project: otherProject, account: otherAccount, user: user, name: "alpha"})

		none, total, err := s.ListAccessible(ctx, project, store.ListFilter{})
		if err != nil || len(none) != 0 || total != 0 {
			t.Fatalf("no scopes: %d %d %v", len(none), total, err)
		}
		visible := store.ListFilter{FolderIDs: []uuid.UUID{folder}, AccountIDs: []uuid.UUID{direct}}
		got, total, err := s.ListAccessible(ctx, project, visible)
		if err != nil || total != 2 || len(got) != 2 || got[0].Session.ID() != second.ID() || got[1].Session.ID() != first.ID() {
			t.Fatalf("visible: %+v %d %v", got, total, err)
		}
		if got[1].FolderID == nil || *got[1].FolderID != folder {
			t.Fatalf("folder id not joined: %+v", got[1])
		}
		searched := visible
		searched.Search = "ALP"
		got, total, err = s.ListAccessible(ctx, project, searched)
		if err != nil || total != 1 || got[0].Session.ID() != first.ID() {
			t.Fatalf("search: %+v %d %v", got, total, err)
		}
		literal := visible
		literal.Search = "%"
		if got, total, err = s.ListAccessible(ctx, project, literal); err != nil || total != 0 || len(got) != 0 {
			t.Fatalf("wildcard search matched: %d %v", total, err)
		}
		paged := visible
		paged.Limit, paged.Offset = 1, 1
		got, total, err = s.ListAccessible(ctx, project, paged)
		if err != nil || total != 2 || len(got) != 1 || got[0].Session.ID() != first.ID() {
			t.Fatalf("paged: %+v %d %v", got, total, err)
		}
		ended := models.StatusEnded
		status := visible
		status.Status = &ended
		if got, total, err = s.ListAccessible(ctx, project, status); err != nil || total != 0 || len(got) != 0 {
			t.Fatalf("status filter: %d %v", total, err)
		}
	})

	t.Run("web session counts and expiry", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		account, _ := fx.NewAccount(t, project)
		user := fx.NewUser(t)
		live := create(t, s, sessionSpec{project: project, account: account, user: user, method: models.AccessMethodWeb})
		expired := create(t, s, sessionSpec{project: project, account: account, user: user, method: models.AccessMethodWeb, expiresIn: -time.Minute})
		create(t, s, sessionSpec{project: project, account: account, user: user, method: models.AccessMethodCLI})
		if n, err := s.CountLiveWebSessions(ctx, user, project); err != nil || n != 2 {
			t.Fatalf("CountLiveWebSessions: %d %v", n, err)
		}
		if n, err := s.EndExpiredWebSessions(ctx, user, project); err != nil || n != 1 {
			t.Fatalf("EndExpiredWebSessions: %d %v", n, err)
		}
		if n, err := s.CountLiveWebSessions(ctx, user, project); err != nil || n != 1 {
			t.Fatalf("CountLiveWebSessions after expiry: %d %v", n, err)
		}
		gone, _ := s.FindByIDFromPrimary(ctx, expired.ID())
		kept, _ := s.FindByIDFromPrimary(ctx, live.ID())
		if gone.Status() != models.StatusEnded || kept.Status() != models.StatusActive {
			t.Fatalf("expired %s live %s", gone.Status(), kept.Status())
		}
	})

	t.Run("org-tree caps count live sessions only", func(t *testing.T) {
		project, org := fx.NewProject(t)
		account, _ := fx.NewAccount(t, project)
		gateway, _ := fx.NewGateway(t, org)
		user := fx.NewUser(t)
		create(t, s, sessionSpec{project: project, account: account, user: user, gateway: &gateway})
		create(t, s, sessionSpec{project: project, account: account, user: user, gateway: &gateway, expiresIn: -time.Minute})
		ended := create(t, s, sessionSpec{project: project, account: account, user: user, gateway: &gateway})
		if _, err := s.End(ctx, ended.ID()); err != nil {
			t.Fatal(err)
		}
		create(t, s, sessionSpec{project: project, account: account, user: fx.NewUser(t), gateway: &gateway})
		owner := models.Owner{Kind: models.OwnerUser, ID: user}
		if n, err := s.CountLiveCLISessionsForOwner(ctx, owner, org); err != nil || n != 1 {
			t.Fatalf("CountLiveCLISessionsForOwner: %d %v", n, err)
		}
		if n, err := s.CountLiveCLISessionsForOwner(ctx, models.Owner{Kind: models.OwnerIdentity, ID: user}, org); err != nil || n != 0 {
			t.Fatalf("identity owner matched a user session: %d %v", n, err)
		}
		if n, err := s.CountLivePostgresRecordingInOrgTree(ctx, org); err != nil || n != 2 {
			t.Fatalf("CountLivePostgresRecordingInOrgTree: %d %v", n, err)
		}
		live, err := s.ListLiveByOrgsAndUsers(ctx, []uuid.UUID{org}, []uuid.UUID{user})
		if err != nil || len(live) != 2 {
			t.Fatalf("ListLiveByOrgsAndUsers: %d %v", len(live), err)
		}
	})

	t.Run("chunks insert once, list in order, and sum Postgres bytes", func(t *testing.T) {
		project, org := fx.NewProject(t)
		account, _ := fx.NewAccount(t, project)
		session := create(t, s, sessionSpec{project: project, account: account, user: fx.NewUser(t)})
		chunk := func(index int, backend models.StorageBackend, bytes int64) models.Chunk {
			c := models.Chunk{
				SessionID: session.ID(), ChunkIndex: index, StartElapsedMs: int64(index) * 10, EndElapsedMs: int64(index)*10 + 9,
				StorageBackend: backend, CiphertextSHA256: make([]byte, 32), CiphertextBytes: bytes, IV: make([]byte, 12),
			}
			if backend == models.StoragePostgres {
				c.EncryptedEventsBlob = make([]byte, bytes)
			} else {
				key := "k"
				c.ExternalChunkObjectKey = &key
			}
			return c
		}
		for _, c := range []models.Chunk{chunk(1, models.StoragePostgres, 5), chunk(0, models.StoragePostgres, 7), chunk(2, models.StorageAWSS3, 100)} {
			if inserted, err := chunks.InsertIgnoreDuplicate(ctx, c); err != nil || !inserted {
				t.Fatalf("insert %d: %v %v", c.ChunkIndex, inserted, err)
			}
		}
		if inserted, err := chunks.InsertIgnoreDuplicate(ctx, chunk(1, models.StoragePostgres, 50)); err != nil || inserted {
			t.Fatalf("duplicate insert: %v %v", inserted, err)
		}
		all, err := chunks.ListBySession(ctx, session.ID())
		if err != nil || len(all) != 3 || all[0].ChunkIndex != 0 || all[2].ChunkIndex != 2 || all[1].CiphertextBytes != 5 {
			t.Fatalf("ListBySession: %+v %v", all, err)
		}
		page, err := chunks.ListBySessionPage(ctx, session.ID(), 1, 1)
		if err != nil || len(page) != 1 || page[0].ChunkIndex != 1 {
			t.Fatalf("ListBySessionPage: %+v %v", page, err)
		}
		found, err := chunks.FindByIndex(ctx, session.ID(), 2)
		if err != nil || found == nil || found.ExternalChunkObjectKey == nil || found.StorageBackend != models.StorageAWSS3 {
			t.Fatalf("FindByIndex: %+v %v", found, err)
		}
		if n, err := chunks.SumPostgresBytesBySession(ctx, session.ID()); err != nil || n != 12 {
			t.Fatalf("SumPostgresBytesBySession: %d %v", n, err)
		}
		if n, err := chunks.SumPostgresBytesInOrgTree(ctx, org); err != nil || n != 12 {
			t.Fatalf("SumPostgresBytesInOrgTree: %d %v", n, err)
		}
	})
}
