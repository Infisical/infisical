package acmetest

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
	"github.com/infisical/api/internal/domain/certificates/acme/store"
)

// Profile is a certificate profile the store can attach accounts to.
type Profile struct {
	ID        uuid.UUID
	ProjectID string
}

func newAccount(t *testing.T, s store.Store, profile Profile, thumbprint string) *models.Account {
	t.Helper()
	account, err := s.CreateAccount(t.Context(), models.NewAccount(models.NewAccountInput{
		ProfileID: profile.ID, Emails: []string{"ops@example.com"}, PublicKey: json.RawMessage(`{"kty":"EC"}`),
		PublicKeyThumbprint: thumbprint, Alg: "ES256",
	}))
	if err != nil {
		t.Fatal(err)
	}
	return account
}

func newOrder(t *testing.T, s store.Store, accountID uuid.UUID, skip bool, ids ...models.Identifier) (*models.Order, []*models.Authorization) {
	t.Helper()
	n := 0
	order, auths, err := models.NewOrder(models.NewOrderInput{
		AccountID: accountID, Identifiers: ids, SkipOwnershipVerification: skip, Now: time.Now(),
	}, func() (string, error) { n++; return "token-" + uuid.NewString(), nil })
	if err != nil {
		t.Fatal(err)
	}
	if err := s.CreateOrder(t.Context(), order, auths); err != nil {
		t.Fatal(err)
	}
	return order, auths
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, newProfile func(t *testing.T) Profile) {
	t.Helper()
	ctx := t.Context()

	t.Run("accounts are found by id and by key within their application scope", func(t *testing.T) {
		profile := newProfile(t)
		account := newAccount(t, s, profile, "thumb-"+uuid.NewString())
		got, err := s.FindAccount(ctx, profile.ID, account.ID())
		if err != nil || got == nil || got.Thumbprint() != account.Thumbprint() || len(got.Emails()) != 1 {
			t.Fatalf("FindAccount: %+v %v", got, err)
		}
		byKey, err := s.FindAccountByKey(ctx, profile.ID, "ES256", account.Thumbprint(), nil)
		if err != nil || byKey == nil || byKey.ID() != account.ID() {
			t.Fatalf("FindAccountByKey: %+v %v", byKey, err)
		}
		other := uuid.New()
		if got, err := s.FindAccountByKey(ctx, profile.ID, "ES256", account.Thumbprint(), &other); got != nil || err != nil {
			t.Fatalf("FindAccountByKey with another application: %+v %v", got, err)
		}
		if got, err := s.FindAccountByKey(ctx, profile.ID, "RS256", account.Thumbprint(), nil); got != nil || err != nil {
			t.Fatalf("FindAccountByKey with another alg: %+v %v", got, err)
		}
		if got, err := s.FindAccount(ctx, newProfile(t).ID, account.ID()); got != nil || err != nil {
			t.Fatalf("FindAccount in another profile: %+v %v", got, err)
		}
	})

	t.Run("orders keep their authorizations sorted and challenges", func(t *testing.T) {
		profile := newProfile(t)
		account := newAccount(t, s, profile, "thumb-"+uuid.NewString())
		order, auths := newOrder(t, s, account.ID(), false,
			models.Identifier{Type: models.IdentifierDNS, Value: "*.b.example.com"},
			models.Identifier{Type: models.IdentifierDNS, Value: "a.example.com"})
		got, err := s.FindOrder(ctx, account.ID(), order.ID())
		if err != nil || got == nil || got.Status() != models.OrderPending {
			t.Fatalf("FindOrder: %+v %v", got, err)
		}
		if a := got.Authorizations(); len(a) != 2 || a[0].IdentifierValue != "a.example.com" || !a[1].Wildcard || a[1].Identifier().Value != "*.b.example.com" {
			t.Fatalf("authorizations: %+v", a)
		}
		auth, err := s.FindAuthorization(ctx, account.ID(), auths[0].ID())
		if err != nil || auth == nil || len(auth.Challenges()) != 1 || auth.Challenges()[0].Type != models.ChallengeDNS01 {
			t.Fatalf("FindAuthorization: %+v %v", auth, err)
		}
		if got, err := s.FindOrder(ctx, uuid.New(), order.ID()); got != nil || err != nil {
			t.Fatalf("FindOrder of another account: %+v %v", got, err)
		}
		if got, err := s.FindAuthorization(ctx, uuid.New(), auths[0].ID()); got != nil || err != nil {
			t.Fatalf("FindAuthorization of another account: %+v %v", got, err)
		}
		ids, err := s.ListOrderIDs(ctx, account.ID())
		if err != nil || len(ids) != 1 || ids[0] != order.ID() {
			t.Fatalf("ListOrderIDs: %v %v", ids, err)
		}
	})

	t.Run("validating every challenge makes the order ready", func(t *testing.T) {
		profile := newProfile(t)
		account := newAccount(t, s, profile, "thumb-"+uuid.NewString())
		order, auths := newOrder(t, s, account.ID(), false,
			models.Identifier{Type: models.IdentifierDNS, Value: "a.example.com"},
			models.Identifier{Type: models.IdentifierIP, Value: "8.8.8.8"})
		first := auths[0].Challenges()[0]
		target, err := s.FindChallengeTarget(ctx, first.ID)
		if err != nil || target == nil || target.ProjectID != profile.ProjectID || target.AccountThumbprint != account.Thumbprint() {
			t.Fatalf("FindChallengeTarget: %+v %v", target, err)
		}
		if err := s.SetChallengeStatus(ctx, first.ID, models.ChallengeProcessing); err != nil {
			t.Fatal(err)
		}
		if err := s.MarkChallengeValid(ctx, first.ID); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindOrder(ctx, account.ID(), order.ID()); got.Status() != models.OrderPending {
			t.Fatalf("order after one of two: %s", got.Status())
		}
		if err := s.MarkChallengeValid(ctx, auths[1].Challenges()[0].ID); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindOrder(ctx, account.ID(), order.ID()); got.Status() != models.OrderReady {
			t.Fatalf("order after all: %s", got.Status())
		}
		c, err := s.FindChallenge(ctx, account.ID(), auths[0].ID(), first.ID)
		if err != nil || c == nil || c.Status != models.ChallengeValid || c.ValidatedAt == nil {
			t.Fatalf("FindChallenge: %+v %v", c, err)
		}
	})

	t.Run("an invalid challenge invalidates its pending order", func(t *testing.T) {
		profile := newProfile(t)
		account := newAccount(t, s, profile, "thumb-"+uuid.NewString())
		order, auths := newOrder(t, s, account.ID(), false, models.Identifier{Type: models.IdentifierDNS, Value: "c.example.com"})
		if err := s.MarkChallengeInvalid(ctx, auths[0].Challenges()[0].ID); err != nil {
			t.Fatal(err)
		}
		if got, _ := s.FindOrder(ctx, account.ID(), order.ID()); got.Status() != models.OrderInvalid {
			t.Fatalf("order: %s", got.Status())
		}
	})

	t.Run("order status changes and locks", func(t *testing.T) {
		profile := newProfile(t)
		account := newAccount(t, s, profile, "thumb-"+uuid.NewString())
		order, _ := newOrder(t, s, account.ID(), true, models.Identifier{Type: models.IdentifierDNS, Value: "d.example.com"})
		locked, err := s.LockOrder(ctx, order.ID())
		if err != nil || locked == nil || locked.Status() != models.OrderReady {
			t.Fatalf("LockOrder: %+v %v", locked, err)
		}
		msg := "boom"
		if err := s.UpdateOrderStatus(ctx, order.ID(), store.OrderStatusChange{Status: models.OrderInvalid, Error: &msg}); err != nil {
			t.Fatal(err)
		}
		got, _ := s.LockOrder(ctx, order.ID())
		if got.Status() != models.OrderInvalid || got.Record().Error == nil || *got.Record().Error != "boom" {
			t.Fatalf("after update: %+v", got.Record())
		}
		if got, err := s.LockOrder(ctx, uuid.New()); got != nil || err != nil {
			t.Fatalf("LockOrder missing: %+v %v", got, err)
		}
	})
}
