package service_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsharing/service"
	secretsharingtest "github.com/infisical/api/internal/domain/secretsmanager/secretsharing/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type orgAccess struct{ denied bool }

func (o orgAccess) AssertMember(context.Context, *auth.Identity, uuid.UUID) error {
	if o.denied {
		return errutil.Forbidden("not a member")
	}
	return nil
}

func (o orgAccess) AssertManageSettings(ctx context.Context, a *auth.Identity, org uuid.UUID) error {
	return o.AssertMember(ctx, a, org)
}

type orgs struct {
	policies map[uuid.UUID]*models.OrgPolicy
	members  map[string]bool
	active   bool
}

func (o *orgs) Policy(_ context.Context, id uuid.UUID) (*models.OrgPolicy, error) {
	return o.policies[id], nil
}
func (o *orgs) OrgName(context.Context, uuid.UUID) (string, error) { return "Acme", nil }
func (o *orgs) MemberEmails(context.Context, uuid.UUID) (map[string]bool, error) {
	return o.members, nil
}
func (o *orgs) HasActiveMembership(context.Context, auth.ActorType, uuid.UUID, uuid.UUID) (bool, error) {
	return o.active, nil
}

type principals struct{ users map[uuid.UUID]*service.User }

func (p principals) User(_ context.Context, id uuid.UUID) (*service.User, error) {
	return p.users[id], nil
}
func (p principals) IdentityName(context.Context, uuid.UUID) (*string, error) {
	name := "bot"
	return &name, nil
}

type plans struct{}

func (plans) HasBranding(context.Context, uuid.UUID) (bool, error) { return true, nil }

type cipher struct{}

func (cipher) EncryptWithRootKey(p []byte) ([]byte, error) { return append([]byte("enc:"), p...), nil }
func (cipher) DecryptWithRootKey(c []byte) ([]byte, error) { return c[4:], nil }

type notifier struct{ sent []service.ShareNotice }

func (n *notifier) NotifyShared(_ context.Context, notice service.ShareNotice) error {
	n.sent = append(n.sent, notice)
	return nil
}

type instance struct{ disabled bool }

func (i instance) PublicSharingDisabled(context.Context) (bool, error) { return i.disabled, nil }

type env struct {
	svc      *service.Service
	store    *secretsharingtest.FakeStore
	orgs     *orgs
	notifier *notifier
	access   *orgAccess
	orgID    uuid.UUID
	user     *auth.Identity
}

func newEnv(t *testing.T) *env {
	t.Helper()
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	fake := secretsharingtest.NewFakeStore()
	orgID, userID := uuid.New(), uuid.New()
	e := &env{
		store: fake, orgID: orgID, notifier: &notifier{}, access: &orgAccess{},
		orgs: &orgs{policies: map[uuid.UUID]*models.OrgPolicy{orgID: {RootOrgID: orgID, AllowOutsideOrg: true}},
			members: map[string]bool{"member@example.com": true}, active: true},
		user: &auth.Identity{Actor: auth.ActorTypeUser, ActorID: userID, OrgID: orgID},
	}
	e.svc = service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{
		Tx:      pgtx.NewInMemoryRunner(service.Stores{Secrets: fake}, fake.Snapshot),
		Secrets: fake, Assets: fake, OrgAccess: e.access, Orgs: e.orgs,
		Principals: principals{users: map[uuid.UUID]*service.User{userID: {Username: "alice", Email: "member@example.com"}}},
		Plans:      plans{}, Cipher: cipher{}, Notifier: e.notifier, Instance: instance{}, SaltRounds: 4,
		SiteURL: "https://app.example.com",
	})
	return e
}

func ptr[T any](v T) *T { return &v }

func assertErr(t *testing.T, err error, status int, msg string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || (msg != "" && e.Message != msg) {
		t.Fatalf("want %d %q, got %v", status, msg, err)
	}
}

func (e *env) share(t *testing.T, in service.CreateInput) string {
	t.Helper()
	if in.ExpiresIn == 0 {
		in.ExpiresIn = time.Hour
	}
	if in.AccessType == "" {
		in.AccessType = models.AccessOrganization
	}
	if in.SecretValue == "" {
		in.SecretValue = "s3cret"
	}
	created, err := e.svc.Create(context.Background(), e.user, in)
	if err != nil {
		t.Fatal(err)
	}
	id, _ := created.Secret.PublicID()
	return id
}

func TestCreateRejectionsLeaveNoRow(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name   string
		setup  func(e *env)
		in     service.CreateInput
		status int
		msg    string
	}{
		{"not a member", func(e *env) { e.access.denied = true }, service.CreateInput{ExpiresIn: time.Hour}, 403, ""},
		{"too short", nil, service.CreateInput{ExpiresIn: time.Minute}, 400, "Expiration time cannot be less than 5 mins"},
		{"too long", nil, service.CreateInput{ExpiresIn: 31 * 24 * time.Hour}, 400, "Expiration date cannot be more than 30 days"},
		{"outside org refused", func(e *env) { e.orgs.policies[e.orgID].AllowOutsideOrg = false },
			service.CreateInput{ExpiresIn: time.Hour, AccessType: models.AccessAnyone}, 400,
			"Organization does not allow sharing secrets to members outside of this organization"},
		{"lifetime limit", func(e *env) { e.orgs.policies[e.orgID].MaxLifetimeSeconds = ptr(600) },
			service.CreateInput{ExpiresIn: time.Hour}, 400, "Secret lifetime exceeds organization limit"},
		{"view limit", func(e *env) { e.orgs.policies[e.orgID].MaxViewLimit = ptr(2) },
			service.CreateInput{ExpiresIn: time.Hour}, 400, "Secret max views parameter exceeds organization limit"},
		{"non member under org access", nil,
			service.CreateInput{ExpiresIn: time.Hour, AccessType: models.AccessOrganization, Emails: []string{"x@other.com"}}, 400,
			"Your access type does not allow sharing secrets to members outside of this organization"},
		{"external without password", nil,
			service.CreateInput{ExpiresIn: time.Hour, AccessType: models.AccessAnyone, Emails: []string{"x@other.com"}, AllowExternalEmails: true}, 400,
			"A password is required when sharing secrets with users outside of Infisical"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			if tc.setup != nil {
				tc.setup(e)
			}
			if tc.in.AccessType == "" {
				tc.in.AccessType = models.AccessOrganization
			}
			tc.in.SecretValue = "v"
			_, err := e.svc.Create(ctx, e.user, tc.in)
			assertErr(t, err, tc.status, tc.msg)
			if e.store.Len() != 0 || len(e.notifier.sent) != 0 {
				t.Fatal("rejected create wrote state")
			}
		})
	}
}

func TestCreateNotifiesRecipients(t *testing.T) {
	e := newEnv(t)
	e.share(t, service.CreateInput{AccessType: models.AccessAnyone, Password: ptr("pw"), AllowExternalEmails: true,
		Emails: []string{"member@example.com", "guest@other.com"}})
	if len(e.notifier.sent) != 2 || e.notifier.sent[0].SenderUsername == nil || *e.notifier.sent[0].SenderUsername != "alice" ||
		e.notifier.sent[1].SenderUsername != nil || !e.notifier.sent[1].IsPasswordProtected {
		t.Fatalf("unexpected notices: %+v", e.notifier.sent)
	}
}

func TestAccessUsesUpViews(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	id := e.share(t, service.CreateInput{MaxViews: ptr(1)})
	revealed, err := e.svc.Access(ctx, e.user, id, nil)
	if err != nil || revealed.Value != "s3cret" || revealed.OrgName == nil || *revealed.OrgName != "Acme" {
		t.Fatalf("access: %+v %v", revealed, err)
	}
	_, err = e.svc.Access(ctx, e.user, id, nil)
	assertErr(t, err, 404, "The shared secret has reached its view limit")
	_, err = e.svc.Get(ctx, e.user, id)
	assertErr(t, err, 404, "The shared secret has reached its view limit")
}

func TestAccessPassword(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	id := e.share(t, service.CreateInput{Password: ptr("pw"), MaxViews: ptr(3)})
	_, err := e.svc.Access(ctx, e.user, id, nil)
	assertErr(t, err, 401, "Password is required to access this secret")
	_, err = e.svc.Access(ctx, e.user, id, ptr("nope"))
	assertErr(t, err, 401, "Invalid credentials")
	view, _ := e.svc.Get(ctx, e.user, id)
	if left := *view.Secret.Record().ExpiresAfterViews; left != 3 {
		t.Fatalf("failed access used a view: %d left", left)
	}
	if _, err := e.svc.Access(ctx, e.user, id, ptr("pw")); err != nil {
		t.Fatal(err)
	}
}

func TestOrgScopedShareNeedsViewer(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	id := e.share(t, service.CreateInput{})
	_, err := e.svc.Get(ctx, nil, id)
	assertErr(t, err, http.StatusUnauthorized, "Authentication required to view this secret")

	other := uuid.New()
	e.orgs.policies[other] = &models.OrgPolicy{RootOrgID: other}
	_, err = e.svc.Get(ctx, &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: other}, id)
	assertErr(t, err, 403, "You do not have access to this secret")
}

func TestRecipientListRestrictsViewers(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	id := e.share(t, service.CreateInput{AccessType: models.AccessAnyone, Emails: []string{"someone@example.com"}})
	_, err := e.svc.Get(ctx, nil, id)
	assertErr(t, err, 401, "Authentication required to view this secret")
	_, err = e.svc.Get(ctx, e.user, id)
	assertErr(t, err, 403, "You are not authorized to view this secret")
}

func TestDeleteChecksOwner(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	id := e.share(t, service.CreateInput{})
	stranger := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: e.orgID}
	_, err := e.svc.Delete(ctx, stranger, id)
	assertErr(t, err, 403, "User does not have permission to delete shared secret")
	if e.store.Len() != 1 {
		t.Fatal("rejected delete removed the row")
	}
	if _, err := e.svc.Delete(ctx, e.user, id); err != nil {
		t.Fatal(err)
	}
	_, err = e.svc.Delete(ctx, e.user, id)
	assertErr(t, err, 404, "Shared secret with ID '"+id+"' not found")
}

func TestListAndPublic(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	e.share(t, service.CreateInput{})
	e.share(t, service.CreateInput{})
	list, total, err := e.svc.List(ctx, e.user, 0, 1)
	if err != nil || total != 2 || len(list) != 1 {
		t.Fatalf("list: %d %d %v", len(list), total, err)
	}
	secret, err := e.svc.CreatePublic(ctx, service.PublicInput{SecretValue: "x", ExpiresIn: time.Hour})
	if err != nil || secret.Record().AccessType != models.AccessAnyone || secret.Record().OrgID != nil {
		t.Fatalf("public: %v", err)
	}
	id, _ := secret.PublicID()
	if revealed, err := e.svc.Access(ctx, nil, id, nil); err != nil || revealed.Value != "x" || revealed.OrgName != nil {
		t.Fatalf("anonymous access: %+v %v", revealed, err)
	}
}

func TestBranding(t *testing.T) {
	ctx := context.Background()
	e := newEnv(t)
	if b, err := e.svc.Branding(ctx, e.user, e.orgID); err != nil || b != nil {
		t.Fatalf("empty branding: %+v %v", b, err)
	}
	if err := e.svc.UploadAsset(ctx, e.user, models.AssetBrandLogo, models.Asset{ContentType: "image/png", Data: []byte{1}}); err != nil {
		t.Fatal(err)
	}
	b, err := e.svc.Branding(ctx, nil, e.orgID)
	if err != nil || b == nil || !b.HasLogo || b.HasFavicon {
		t.Fatalf("branding: %+v %v", b, err)
	}
	e.access.denied = true
	assertErr(t, e.svc.DeleteAsset(ctx, e.user, models.AssetBrandLogo), 403, "")
	if a, _ := e.svc.BrandAsset(ctx, nil, e.orgID, models.AssetBrandLogo); a == nil {
		t.Fatal("rejected delete removed the asset")
	}
}
