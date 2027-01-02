package service_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/service"
	"github.com/infisical/api/internal/domain/pam/accounttype"
)

func TestGetOrCreateSSHCA_CreatesOnceThenReturnsStoredKey(t *testing.T) {
	e := newEnv(t)
	e.perms.allowed[service.ActionEditAccounts] = true
	a := e.add(t, projectID, accounttype.SSH, `{}`, `{}`, true)

	first, err := e.svc.GetOrCreateSSHCA(t.Context(), e.actor, a.ID())
	if err != nil {
		t.Fatal(err)
	}
	if !first.Created || first.KeyAlgorithm != "ed25519" || !strings.HasPrefix(first.PublicKey, "ssh-ed25519 ") ||
		!strings.HasSuffix(first.PublicKey, " Infisical\n") {
		t.Fatalf("first = %+v", first)
	}
	second, err := e.svc.GetOrCreateSSHCA(t.Context(), e.actor, a.ID())
	if err != nil {
		t.Fatal(err)
	}
	if second.Created || second.PublicKey != first.PublicKey {
		t.Fatalf("second = %+v", second)
	}
}

func TestGetOrCreateSSHCA_Rejections(t *testing.T) {
	e := newEnv(t)
	ssh := e.add(t, projectID, accounttype.SSH, `{}`, `{}`, true)
	pg := e.add(t, projectID, accounttype.Postgres, `{}`, `{}`, true)
	other := e.add(t, "other-project", accounttype.SSH, `{}`, `{}`, true)

	_, err := e.svc.GetOrCreateSSHCA(t.Context(), e.actor, uuid.New())
	assertStatus(t, err, http.StatusNotFound, "")
	_, err = e.svc.GetOrCreateSSHCA(t.Context(), e.actor, other.ID())
	assertStatus(t, err, http.StatusNotFound, "")
	_, err = e.svc.GetOrCreateSSHCA(t.Context(), e.actor, ssh.ID())
	assertStatus(t, err, http.StatusForbidden, "")

	e.perms.allowed[service.ActionEditAccounts] = true
	_, err = e.svc.GetOrCreateSSHCA(t.Context(), e.actor, pg.ID())
	assertStatus(t, err, http.StatusBadRequest, "SSH certificate authorities are only available for SSH accounts")

	for _, id := range []uuid.UUID{ssh.ID(), pg.ID(), other.ID()} {
		d, err := e.store.FindDetail(t.Context(), id)
		if err != nil || len(d.Account.EncryptedInternalMetadata()) != 0 {
			t.Fatalf("metadata written for %s: %v", id, err)
		}
	}
}
