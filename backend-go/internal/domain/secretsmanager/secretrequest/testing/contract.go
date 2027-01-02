package secretrequesttest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrequest/store"
)

// Fixtures create the rows a request points at: an organization (returns its ID, registered under name)
// and a user (returns its ID, registered under username).
type Fixtures struct {
	NewOrg  func(t *testing.T, name string) uuid.UUID
	NewUser func(t *testing.T, username string) uuid.UUID
}

func newRequest(t *testing.T, userID, orgID uuid.UUID, name string) *models.Request {
	t.Helper()
	req, err := models.New(models.NewInput{
		UserID: userID, OrgID: orgID, Name: &name, AccessType: models.AccessOrganization, Lifetime: time.Hour,
	}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return req
}

// RunStoreContract is the behaviour every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find with requester", func(t *testing.T) {
		orgName, username := "org-"+uuid.NewString(), "user-"+uuid.NewString()
		org, user := fx.NewOrg(t, orgName), fx.NewUser(t, username)
		created, err := s.Create(ctx, newRequest(t, user, org, "db password"))
		if err != nil || created == nil || created.HasValue() || created.Record().Type != models.TypeRequest {
			t.Fatalf("Create: %+v %v", created, err)
		}
		found, err := s.FindRequest(ctx, created.ID().String())
		if err != nil || found == nil || found.ID() != created.ID() {
			t.Fatalf("FindRequest: %+v %v", found, err)
		}
		rec := found.Record()
		if rec.Requester == nil || rec.Requester.OrganizationName != orgName || rec.Requester.Username != username {
			t.Fatalf("requester: %+v", rec.Requester)
		}
		if rec.AccessType != models.AccessOrganization || *rec.Name != "db password" || *rec.OrgID != org || *rec.UserID != user {
			t.Fatalf("record: %+v", rec)
		}
		if anyType, err := s.FindAny(ctx, created.ID().String()); err != nil || anyType == nil {
			t.Fatalf("FindAny: %+v %v", anyType, err)
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		id := uuid.NewString()
		if got, err := s.FindRequest(ctx, id); got != nil || err != nil {
			t.Fatalf("FindRequest: %+v %v", got, err)
		}
		if got, err := s.FindAny(ctx, id); got != nil || err != nil {
			t.Fatalf("FindAny: %+v %v", got, err)
		}
		if got, err := s.SetValue(ctx, id, []byte("x")); got != nil || err != nil {
			t.Fatalf("SetValue: %+v %v", got, err)
		}
		if got, err := s.Delete(ctx, id); got != nil || err != nil {
			t.Fatalf("Delete: %+v %v", got, err)
		}
	})

	t.Run("set value once, clear only the same value", func(t *testing.T) {
		org, user := fx.NewOrg(t, "org-"+uuid.NewString()), fx.NewUser(t, "user-"+uuid.NewString())
		created, err := s.Create(ctx, newRequest(t, user, org, "r"))
		if err != nil {
			t.Fatal(err)
		}
		id := created.ID().String()
		set, err := s.SetValue(ctx, id, []byte("cipher"))
		if err != nil || set == nil || string(set.EncryptedSecret()) != "cipher" {
			t.Fatalf("SetValue: %+v %v", set, err)
		}
		if again, err := s.SetValue(ctx, id, []byte("other")); again != nil || err != nil {
			t.Fatalf("second SetValue must not overwrite: %+v %v", again, err)
		}
		if err := s.ClearValue(ctx, id, []byte("other")); err != nil {
			t.Fatal(err)
		}
		if found, _ := s.FindRequest(ctx, id); string(found.EncryptedSecret()) != "cipher" {
			t.Fatal("ClearValue with another value cleared the stored one")
		}
		if err := s.ClearValue(ctx, id, []byte("cipher")); err != nil {
			t.Fatal(err)
		}
		if found, _ := s.FindRequest(ctx, id); found.HasValue() {
			t.Fatal("ClearValue left the value")
		}
	})

	t.Run("list and count are scoped to owner and organization, newest first", func(t *testing.T) {
		org, other := fx.NewOrg(t, "org-"+uuid.NewString()), fx.NewOrg(t, "org-"+uuid.NewString())
		user, stranger := fx.NewUser(t, "user-"+uuid.NewString()), fx.NewUser(t, "user-"+uuid.NewString())
		for _, name := range []string{"a", "b", "c"} {
			if _, err := s.Create(ctx, newRequest(t, user, org, name)); err != nil {
				t.Fatal(err)
			}
			time.Sleep(2 * time.Millisecond)
		}
		if _, err := s.Create(ctx, newRequest(t, user, other, "elsewhere")); err != nil {
			t.Fatal(err)
		}
		if _, err := s.Create(ctx, newRequest(t, stranger, org, "theirs")); err != nil {
			t.Fatal(err)
		}
		owner := models.Owner{ID: user}
		list, err := s.ListByOwner(ctx, org.String(), owner, 0, 2)
		if err != nil || len(list) != 2 || *list[0].Name() != "c" || *list[1].Name() != "b" {
			t.Fatalf("ListByOwner: %+v %v", list, err)
		}
		if page, err := s.ListByOwner(ctx, org.String(), owner, 2, 25); err != nil || len(page) != 1 || *page[0].Name() != "a" {
			t.Fatalf("ListByOwner offset: %+v %v", page, err)
		}
		if n, err := s.CountByOwner(ctx, org.String(), owner); err != nil || n != 3 {
			t.Fatalf("CountByOwner: %d %v", n, err)
		}
		if n, err := s.CountByOwner(ctx, org.String(), models.Owner{IsIdentity: true, ID: user}); err != nil || n != 0 {
			t.Fatalf("identity owner count: %d %v", n, err)
		}
	})

	t.Run("delete returns the row and removes it", func(t *testing.T) {
		org, user := fx.NewOrg(t, "org-"+uuid.NewString()), fx.NewUser(t, "user-"+uuid.NewString())
		created, err := s.Create(ctx, newRequest(t, user, org, "gone"))
		if err != nil {
			t.Fatal(err)
		}
		deleted, err := s.Delete(ctx, created.ID().String())
		if err != nil || deleted == nil || deleted.ID() != created.ID() {
			t.Fatalf("Delete: %+v %v", deleted, err)
		}
		if got, _ := s.FindAny(ctx, created.ID().String()); got != nil {
			t.Fatal("request still present after delete")
		}
	})
}
