package service_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/account/store"
	"github.com/infisical/api/internal/domain/pam/accounttype"
)

const pgConn = `{"host":"DB.internal","port":5432,"database":"app"}`

func TestGetRotation_SelfRotationWithFailure(t *testing.T) {
	e := newEnv(t)
	a := e.add(t, projectID, accounttype.Postgres, pgConn, `{"username":"app"}`, true)
	e.store.SetRotationAccount(a.ID(), a.ID())
	rotated := time.Now().UTC().Truncate(time.Second)
	e.store.SetRotationState(a.ID(), "failed", rotated, []byte(`{"message":"permission denied"}`), nil)

	v, err := e.svc.GetRotation(t.Context(), e.actor, a.ID())
	if err != nil {
		t.Fatal(err)
	}
	if !v.IsReady || v.RotationAccountID == nil || *v.RotationAccountID != a.ID() || v.RotationAccountName == nil ||
		*v.RotationAccountName != "acct" || v.LastRotationError == nil || *v.LastRotationError != "permission denied" ||
		!v.LastRotatedAt.Equal(rotated) || len(v.SharedIdentity) != 0 || v.Enabled || v.PasswordRequirements != nil {
		t.Fatalf("view = %+v", v)
	}
}

func TestGetRotation_Readiness(t *testing.T) {
	e := newEnv(t)
	unset := e.add(t, projectID, accounttype.Postgres, pgConn, `{"username":"app"}`, true)
	noCredential := e.add(t, projectID, accounttype.Postgres, pgConn, `{"username":"app"}`, false)
	e.store.SetRotationAccount(noCredential.ID(), noCredential.ID())
	ssh := e.add(t, projectID, accounttype.SSH, `{}`, `{}`, true)
	e.store.SetRotationAccount(ssh.ID(), ssh.ID())
	for _, a := range []*models.Account{unset, noCredential, ssh} {
		v, err := e.svc.GetRotation(t.Context(), e.actor, a.ID())
		if err != nil || v.IsReady {
			t.Fatalf("%s: view = %+v %v", a.ID(), v, err)
		}
	}
}

func TestGetRotation_HidesUnreadableRotator(t *testing.T) {
	e := newEnv(t)
	a := e.add(t, projectID, accounttype.Postgres, pgConn, `{"username":"app"}`, true)
	rotator := e.add(t, projectID, accounttype.Postgres, pgConn, `{"username":"admin"}`, true)
	e.store.SetRotationAccount(a.ID(), rotator.ID())

	v, err := e.svc.GetRotation(t.Context(), e.actor, a.ID())
	if err != nil || v.RotationAccountID == nil || *v.RotationAccountID != rotator.ID() || v.RotationAccountName == nil || !v.IsReady {
		t.Fatalf("readable: %+v %v", v, err)
	}
	e.perms.denied = map[uuid.UUID]bool{rotator.ID(): true}
	v, err = e.svc.GetRotation(t.Context(), e.actor, a.ID())
	if err != nil || v.RotationAccountID != nil || v.RotationAccountName != nil {
		t.Fatalf("unreadable: %+v %v", v, err)
	}
}

func TestGetRotation_SharedIdentity(t *testing.T) {
	e := newEnv(t)
	fp := "CN=app,DC=corp"
	a := e.add(t, projectID, accounttype.Postgres, pgConn, `{"username":"CORP\\App"}`, true)
	sibling := e.add(t, projectID, accounttype.Postgres, pgConn, `{"username":"other"}`, true)
	e.store.SetRotationState(a.ID(), "success", time.Now(), nil, &fp)
	e.store.SetRotationState(sibling.ID(), "success", time.Now(), nil, &fp)
	sameLogin := e.add(t, projectID, accounttype.Postgres, `{"host":"db.INTERNAL","port":5432}`, `{"username":"app@corp"}`, true)
	otherPort := e.add(t, projectID, accounttype.Postgres, `{"host":"db.internal","port":5433}`, `{"username":"app"}`, true)
	hidden := e.add(t, projectID, accounttype.Postgres, pgConn, `{"username":"app"}`, true)
	e.store.AddDiscoveryCredential(store.DiscoveryCredential{SourceName: "ad-scan", CredentialAccountID: sameLogin.ID(),
		Configuration: []byte(`{"credentialAccountIds":["` + otherPort.ID().String() + `","` + hidden.ID().String() + `","` + a.ID().String() + `"]}`)})
	e.perms.denied = map[uuid.UUID]bool{hidden.ID(): true}

	v, err := e.svc.GetRotation(t.Context(), e.actor, a.ID())
	if err != nil {
		t.Fatal(err)
	}
	got := map[uuid.UUID]int{}
	for _, s := range v.SharedIdentity {
		got[s.ID] = len(s.DiscoverySources)
	}
	if len(got) != 2 || got[sibling.ID()] != 0 || got[sameLogin.ID()] != 0 {
		t.Fatalf("shared = %+v", v.SharedIdentity)
	}
}

func TestGetRotation_Rejections(t *testing.T) {
	e := newEnv(t)
	other := e.add(t, "other-project", accounttype.Postgres, pgConn, `{"username":"app"}`, true)
	_, err := e.svc.GetRotation(t.Context(), e.actor, other.ID())
	assertStatus(t, err, http.StatusNotFound, "")
	a := e.add(t, projectID, accounttype.Postgres, pgConn, `{"username":"app"}`, true)
	e.perms.allowed = nil
	_, err = e.svc.GetRotation(t.Context(), e.actor, a.ID())
	assertStatus(t, err, http.StatusForbidden, "")
}

func TestIdentityKey(t *testing.T) {
	cases := []struct {
		typ      accounttype.Type
		conn     map[string]any
		username string
		want     string
	}{
		{accounttype.Postgres, map[string]any{"host": "DB", "port": float64(5432)}, "CORP\\Admin", "sql|db|5432|admin"},
		{accounttype.OracleDB, map[string]any{"host": "db", "port": float64(1521), "database": "ORCL"}, "sys", "sql|db|1521|orcl|sys"},
		{accounttype.OracleDB, map[string]any{"host": "db", "port": float64(1521)}, "sys", ""},
		{accounttype.WindowsAd, map[string]any{"domain": "Corp.Local"}, "admin@corp.local", "ad|corp.local|admin"},
		{accounttype.Windows, map[string]any{"host": "WS1"}, "admin", "win|ws1|admin"},
		{accounttype.SSH, map[string]any{"host": "h"}, "root", ""},
	}
	for _, c := range cases {
		if got := models.IdentityKey(c.typ, c.conn, c.username); got != c.want {
			t.Errorf("IdentityKey(%s, %v, %q) = %q, want %q", c.typ, c.conn, c.username, got, c.want)
		}
	}
}
