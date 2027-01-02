package service_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	"github.com/infisical/api/internal/domain/pam/accounttype"
)

func TestGetHeartbeat_ReportsScheduleAndLastOutcome(t *testing.T) {
	e := newEnv(t)
	tplID := uuid.New()
	e.store.AddTemplate(tplID, &models.Template{Type: accounttype.Postgres, Name: "db-tpl",
		Settings: []byte(`{"heartbeat":{"enabled":true,"intervalSeconds":7200}}`)})
	a, err := models.New(&models.NewInput{ProjectID: projectID, TemplateID: tplID, Name: "acct",
		EncryptedConnectionDetails: []byte(`{}`), EncryptedCredentials: []byte(`{}`)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.store.Create(t.Context(), a); err != nil {
		t.Fatal(err)
	}
	checked := time.Now().UTC().Truncate(time.Second)
	e.store.SetHeartbeat(a.ID(), "invalid-credentials", checked, []byte(`{"message":"password authentication failed"}`))

	v, err := e.svc.GetHeartbeat(t.Context(), e.actor, a.ID())
	if err != nil {
		t.Fatal(err)
	}
	if !v.Enabled || v.IntervalSeconds == nil || *v.IntervalSeconds != 7200 || v.TemplateName != "db-tpl" {
		t.Fatalf("schedule = %+v", v)
	}
	if v.Status == nil || *v.Status != "invalid-credentials" || !v.LastCheckedAt.Equal(checked) ||
		v.LastMessage == nil || *v.LastMessage != "password authentication failed" || v.LastHealthyAt != nil {
		t.Fatalf("outcome = %+v", v)
	}
}

func TestGetHeartbeat_NeverCheckedIsDisabledAndEmpty(t *testing.T) {
	e := newEnv(t)
	a := e.add(t, projectID, accounttype.SSH, `{}`, `{}`, true)
	v, err := e.svc.GetHeartbeat(t.Context(), e.actor, a.ID())
	if err != nil {
		t.Fatal(err)
	}
	if v.Enabled || v.IntervalSeconds != nil || v.Status != nil || v.LastMessage != nil {
		t.Fatalf("view = %+v", v)
	}
}

func TestGetHeartbeat_Rejections(t *testing.T) {
	e := newEnv(t)
	other := e.add(t, "other-project", accounttype.SSH, `{}`, `{}`, true)
	_, err := e.svc.GetHeartbeat(t.Context(), e.actor, other.ID())
	assertStatus(t, err, http.StatusNotFound, "")
	a := e.add(t, projectID, accounttype.SSH, `{}`, `{}`, true)
	delete(e.perms.allowed, "read-accounts")
	_, err = e.svc.GetHeartbeat(t.Context(), e.actor, a.ID())
	assertStatus(t, err, http.StatusForbidden, "")
}
