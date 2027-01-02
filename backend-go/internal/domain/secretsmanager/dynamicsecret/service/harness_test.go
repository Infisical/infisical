package service

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/infisical/api/internal/platform/mail"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/providers"
	dynamicsecrettest "github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/queue"
)

const maxRevocationAttempts = 3

var errConnectionRefused = errors.New("connection refused")

// harnessStore injects failures into the fake store and can serve a stale revocationFailing flag,
// standing in for a snapshot taken before another lease of the same config flipped the row.
type harnessStore struct {
	*dynamicsecrettest.Fake
	staleFlag         *bool
	setFailingErr     error
	saveLeaseErr      error
	createLeaseErr    error
	revocationFlagSet int
}

func (s *harnessStore) FindByID(ctx context.Context, id uuid.UUID) (*models.DynamicSecret, error) {
	ds, err := s.Fake.FindByID(ctx, id)
	if err != nil || ds == nil || s.staleFlag == nil {
		return ds, err
	}
	rec := ds.Record()
	rec.RevocationFailing = *s.staleFlag
	return models.Restore(rec), nil
}

func (s *harnessStore) SetRevocationFailing(ctx context.Context, id uuid.UUID, failing bool) (bool, error) {
	if s.setFailingErr != nil {
		return false, s.setFailingErr
	}
	changed, err := s.Fake.SetRevocationFailing(ctx, id, failing)
	if changed {
		s.revocationFlagSet++
	}
	return changed, err
}

func (s *harnessStore) SaveLease(ctx context.Context, lease *models.Lease) (*models.Lease, error) {
	if s.saveLeaseErr != nil {
		return nil, s.saveLeaseErr
	}
	return s.Fake.SaveLease(ctx, lease)
}

func (s *harnessStore) CreateLease(ctx context.Context, lease *models.Lease) (*models.Lease, error) {
	if s.createLeaseErr != nil {
		return nil, s.createLeaseErr
	}
	return s.Fake.CreateLease(ctx, lease)
}

type fakeProvider struct {
	mu      sync.Mutex
	created []providers.CreateRequest
	revoked []string
	revoke  func(entityID string) error
}

func (p *fakeProvider) ValidateInputs(_ context.Context, inputs providers.Inputs, _ providers.ValidateMeta) (providers.Inputs, error) {
	return inputs, nil
}

func (p *fakeProvider) ValidateConnection(context.Context, providers.Inputs, string) error {
	return nil
}

func (p *fakeProvider) Create(_ context.Context, req providers.CreateRequest) (*providers.Issued, error) {
	p.mu.Lock()
	p.created = append(p.created, req)
	p.mu.Unlock()
	return &providers.Issued{EntityID: "entity-new", Data: map[string]any{"USERNAME": "entity-new"}}, nil
}

func (p *fakeProvider) Revoke(_ context.Context, req providers.RevokeRequest) (string, error) {
	p.mu.Lock()
	p.revoked = append(p.revoked, req.EntityID)
	p.mu.Unlock()
	if p.revoke != nil {
		if err := p.revoke(req.EntityID); err != nil {
			return "", err
		}
	}
	return req.EntityID, nil
}

func (p *fakeProvider) Renew(_ context.Context, _ providers.Inputs, entityID string, _ time.Time, _ string) (string, error) {
	return entityID, nil
}

func (p *fakeProvider) PersistedLeaseFields() []string { return nil }

func (p *fakeProvider) revokedCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.revoked)
}

type fakeRevocations struct {
	scheduled []uuid.UUID
	cancelled []uuid.UUID
	failed    []uuid.UUID
	emails    []uuid.UUID
	pruned    []uuid.UUID
	cancelErr func(leaseID uuid.UUID) error
}

func (r *fakeRevocations) Schedule(_ context.Context, leaseID, _ uuid.UUID, _ time.Time) error {
	r.scheduled = append(r.scheduled, leaseID)
	return nil
}

func (r *fakeRevocations) Cancel(_ context.Context, leaseID uuid.UUID) error {
	r.cancelled = append(r.cancelled, leaseID)
	if r.cancelErr != nil {
		return r.cancelErr(leaseID)
	}
	return nil
}

func (r *fakeRevocations) CancelRestored(context.Context, uuid.UUID) error { return nil }

func (r *fakeRevocations) QueueFailed(_ context.Context, leaseID, _ uuid.UUID) error {
	r.failed = append(r.failed, leaseID)
	return nil
}

func (r *fakeRevocations) Prune(_ context.Context, dynamicSecretID uuid.UUID) error {
	r.pruned = append(r.pruned, dynamicSecretID)
	return nil
}

func (r *fakeRevocations) QueueFailureEmail(_ context.Context, leaseID, _ uuid.UUID) error {
	r.emails = append(r.emails, leaseID)
	return nil
}

type fakeProjects struct{ project *Project }

func (p fakeProjects) FindByID(_ context.Context, id string) (*Project, error) {
	if id != p.project.ID {
		return nil, nil
	}
	return p.project, nil
}

func (p fakeProjects) FindBySlug(_ context.Context, _, slug string) (*Project, error) {
	if slug != "project" {
		return nil, nil
	}
	return p.project, nil
}

type fakeFolders struct{ folder *Folder }

func (f fakeFolders) FindByPath(_ context.Context, _, environment, secretPath string) (*Folder, error) {
	if environment != f.folder.Environment || secretPath != f.folder.Path {
		return nil, nil
	}
	return f.folder, nil
}

func (f fakeFolders) FindByID(_ context.Context, id uuid.UUID) (*Folder, error) {
	if id != f.folder.ID {
		return nil, nil
	}
	return f.folder, nil
}

type fakeAbility struct{ denied map[Action]bool }

func (a fakeAbility) Can(action Action, _, _ string, _ []models.MetadataEntry) bool {
	return !a.denied[action]
}

func (a fakeAbility) Assert(action Action, environment, secretPath string, metadata []models.MetadataEntry) error {
	if !a.Can(action, environment, secretPath, metadata) {
		return errutil.Forbidden("You are not allowed to %s on dynamic-secrets", action)
	}
	return nil
}

func (a fakeAbility) AssertAny(action Action) error {
	return a.Assert(action, "", "", nil)
}

type fakePermissions struct{ ability *fakeAbility }

func (p fakePermissions) ProjectAbility(context.Context, *auth.Identity, string) (Ability, error) {
	return *p.ability, nil
}

type fakeLicense struct{ allowed *bool }

func (l fakeLicense) HasDynamicSecrets(context.Context, string) bool { return *l.allowed }

type plainCipher struct{}

func (plainCipher) Encrypt(_ context.Context, _ string, plain []byte) ([]byte, error) {
	return plain, nil
}

func (plainCipher) Decrypt(_ context.Context, _ string, cipherText []byte) ([]byte, error) {
	return cipherText, nil
}

type fakeActors struct{}

func (fakeActors) Name(context.Context, *auth.Identity) (string, error) {
	return "jane@example.com", nil
}

type harness struct {
	svc           *Service
	store         *harnessStore
	provider      *fakeProvider
	revocations   *fakeRevocations
	ability       *fakeAbility
	licensed      *bool
	actor         *auth.Identity
	folder        *Folder
	ds            *models.DynamicSecret
	mailer        *fakeMailer
	passwordRules *fakePasswordRules
}

type fakeRecipients struct{}

func (fakeRecipients) ProjectAdminEmails(context.Context, string) ([]string, error) {
	return []string{"admin@example.com"}, nil
}

type fakeMailer struct{ sent []mail.Message }

func (m *fakeMailer) SendMail(_ context.Context, message mail.Message) (mail.Result, error) {
	m.sent = append(m.sent, message)
	return mail.Result{}, nil
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	orgID := uuid.New()
	project := &Project{ID: uuid.NewString(), Name: "Project", OrgID: orgID}
	folder := &Folder{ID: uuid.New(), ProjectID: project.ID, Environment: "dev", Path: "/"}
	fake := dynamicsecrettest.NewFake()
	h := &harness{
		store:         &harnessStore{Fake: fake},
		provider:      &fakeProvider{},
		revocations:   &fakeRevocations{},
		ability:       &fakeAbility{denied: map[Action]bool{}},
		licensed:      new(bool),
		actor:         &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID},
		folder:        folder,
		mailer:        &fakeMailer{},
		passwordRules: &fakePasswordRules{},
	}
	*h.licensed = true
	h.svc = New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{
		Store:       h.store,
		Tx:          pgtx.NewInMemoryRunner(Stores{DynamicSecrets: h.store}, fake.Snapshot),
		Projects:    fakeProjects{project: project},
		Folders:     fakeFolders{folder: folder},
		Permissions: fakePermissions{ability: h.ability},
		License:     fakeLicense{allowed: h.licensed},
		Cipher:      plainCipher{},
		Providers: providers.NewRegistry(map[models.ProviderType]providers.Provider{
			models.ProviderSQLDatabase: h.provider,
		}),
		Revocations:       h.revocations,
		EntraID:           fakeEntra{},
		Actors:            fakeActors{},
		PasswordRules:     h.passwordRules,
		FailureRecipients: fakeRecipients{},
		Mailer:            h.mailer,
		SiteURL:           "https://app.example.com",
		MaxLeaseLimit:     100,
		Now:               time.Now,
	})
	ds, err := fake.Create(context.Background(), folder.ID, models.New(models.NewInput{
		Name: "db", Type: models.ProviderSQLDatabase, DefaultTTL: "1h", FolderID: folder.ID, EncryptedInput: []byte("{}"),
	}))
	if err != nil {
		t.Fatal(err)
	}
	h.ds = ds
	return h
}

func (h *harness) location() Location {
	return Location{ProjectSlug: "project", Environment: "dev", Path: "/"}
}

func (h *harness) addLease(t *testing.T, entityID string) *models.Lease {
	t.Helper()
	lease, err := h.store.Fake.CreateLease(context.Background(),
		models.NewLease(h.ds.ID(), entityID, time.Now().Add(time.Hour), nil, nil))
	if err != nil {
		t.Fatal(err)
	}
	return lease
}

func (h *harness) setRevocationFailing(t *testing.T, failing bool) {
	t.Helper()
	if _, err := h.store.Fake.SetRevocationFailing(context.Background(), h.ds.ID(), failing); err != nil {
		t.Fatal(err)
	}
}

func (h *harness) revocationFailing(t *testing.T) bool {
	t.Helper()
	ds, err := h.store.Fake.FindByID(context.Background(), h.ds.ID())
	if err != nil || ds == nil {
		t.Fatalf("dynamic secret: %v", err)
	}
	return ds.RevocationFailing()
}

func (h *harness) lease(t *testing.T, id uuid.UUID) *models.Lease {
	t.Helper()
	lease, err := h.store.Fake.FindLease(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	return lease
}

func (h *harness) run(t *testing.T, name string, payload any, attempt int) error {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	return h.svc.HandleRevocationJob(context.Background(), &queue.Job{
		Queue: queue.QueueDynamicSecretRevocation, Name: name, Payload: raw,
		AttemptsMade: attempt - 1, MaxAttempts: maxRevocationAttempts,
	})
}

func (h *harness) runScheduled(t *testing.T, leaseID uuid.UUID, attempt int) error {
	t.Helper()
	return h.run(t, queue.JobDynamicSecretRevocation,
		revocationPayload{LeaseID: leaseID.String(), DynamicSecretID: h.ds.ID().String()}, attempt)
}

func (h *harness) runRetry(t *testing.T, leaseID uuid.UUID, attempt int) error {
	t.Helper()
	return h.run(t, queue.JobDynamicSecretRevocation,
		revocationPayload{LeaseID: leaseID.String(), DynamicSecretID: h.ds.ID().String(), IsRetry: true}, attempt)
}

func (h *harness) runPruning(t *testing.T, attempt int) error {
	t.Helper()
	return h.run(t, queue.JobDynamicSecretPruning, pruningPayload{DynamicSecretCfgID: h.ds.ID().String()}, attempt)
}

func (h *harness) markDeleting(t *testing.T) {
	t.Helper()
	ds, err := h.store.Fake.FindByID(context.Background(), h.ds.ID())
	if err != nil {
		t.Fatal(err)
	}
	ds.MarkDeleting()
	if _, err := h.store.Fake.Save(context.Background(), ds); err != nil {
		t.Fatal(err)
	}
}

func failAlways(string) error { return errConnectionRefused }

func failOnce() func(string) error {
	var mu sync.Mutex
	failed := false
	return func(string) error {
		mu.Lock()
		defer mu.Unlock()
		if failed {
			return nil
		}
		failed = true
		return errConnectionRefused
	}
}

type fakeEntra struct{}

func (fakeEntra) Users(context.Context, string, string, string) ([]providers.EntraUser, error) {
	return []providers.EntraUser{{Name: "Ada", ID: "u1", Email: "ada@example.com"}}, nil
}

type fakePasswordRules struct {
	constraints *providers.PasswordConstraints
	err         error
	asked       []string
}

func (f *fakePasswordRules) GeneratedPasswordConstraints(_ context.Context, _, environment, secretPath, provider string) (*providers.PasswordConstraints, error) {
	f.asked = append(f.asked, environment+":"+secretPath+":"+provider)
	return f.constraints, f.err
}
