package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/webhook/models"
	"github.com/infisical/api/internal/domain/secretsmanager/webhook/service"
	webhooktest "github.com/infisical/api/internal/domain/secretsmanager/webhook/testing"
)

type urlSender struct {
	mu     sync.Mutex
	failOn string
	bodies map[string]string
}

func (s *urlSender) Post(_ context.Context, url string, body []byte, _ map[string]string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.bodies[url] = string(body)
	if url == s.failOn {
		return errors.New("connection refused")
	}
	return nil
}

type recordedAudit struct{ entries []map[string]any }

func (a *recordedAudit) RecordWebhookTriggered(_ context.Context, _ string, metadata map[string]any) error {
	a.entries = append(a.entries, metadata)
	return nil
}

func ptrTo[T any](v T) *T { return &v }

func TestTrigger_DeliversToSubscribedHooksAndRecordsOutcome(t *testing.T) {
	st := webhooktest.NewFakeStore()
	project := uuid.NewString()
	env := models.Environment{ID: uuid.New(), Slug: "dev", Name: "Development"}
	st.AddEnvironment(project, env)
	sender := &urlSender{failOn: "https://fail.example.com", bodies: map[string]string{}}
	auditLog := &recordedAudit{}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: st, Cipher: reverseCipher{}, Projects: fakeProjects{}, Sender: sender, AuditLog: auditLog,
		Now: func() time.Time { return time.UnixMilli(1700000000000) },
	})
	add := func(url, path string, typ models.Type, disabled bool, events ...models.Event) *models.Webhook {
		hook := models.New(models.NewInput{ProjectID: project, Environment: env, SecretPath: path, Type: typ,
			EncryptedURL: []byte("enc:" + url)})
		hook.SetDisabled(disabled)
		hook.FilterEvents(events)
		created, err := st.Create(t.Context(), hook)
		if err != nil {
			t.Fatal(err)
		}
		return created
	}
	ok := add("https://ok.example.com", "/app/**", models.TypeGeneral, false)
	failing := add("https://fail.example.com", "/", models.TypeSlack, false)
	add("https://disabled.example.com", "/", models.TypeGeneral, true)
	add("https://rotation-only.example.com", "/", models.TypeGeneral, false, models.EventSecretRotationFailed)
	add("https://other-path.example.com", "/other", models.TypeGeneral, false)

	err := svc.Trigger(t.Context(), models.SecretModified{
		Scope:     models.Scope{ProjectID: project, Environment: "dev", EnvironmentName: "Development", SecretPath: ptrTo("/app/api")},
		ChangedBy: ptrTo("jane@example.com"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(sender.bodies) != 1 {
		t.Fatalf("want 1 delivery (path /app/api only matches /app/**; / does not glob-match), got %v", sender.bodies)
	}
	body := sender.bodies["https://ok.example.com"]
	for _, want := range []string{`"event":"secrets.modified"`, `"projectName":"My Project"`, `"secretPath":"/app/api"`, `"changedBy":"jane@example.com"`} {
		if !strings.Contains(body, want) {
			t.Errorf("body %s missing %s", body, want)
		}
	}
	if strings.Contains(body, "changedByActorType") {
		t.Errorf("absent actor type must be omitted: %s", body)
	}
	saved, _ := st.FindByID(t.Context(), ok.ID())
	if *saved.Record().LastStatus != "success" {
		t.Fatalf("status %v", *saved.Record().LastStatus)
	}
	untouched, _ := st.FindByID(t.Context(), failing.ID())
	if untouched.Record().LastStatus != nil {
		t.Fatal("unsubscribed hook status changed")
	}
	if len(auditLog.entries) != 1 || auditLog.entries[0]["status"] != "success" || auditLog.entries[0]["type"] != "secrets.modified" {
		t.Fatalf("audit %v", auditLog.entries)
	}
	payload := auditLog.entries[0]["payload"].(map[string]any)
	if payload["type"] != "general" || payload["projectName"] != "My Project" {
		t.Fatalf("audit payload %v", payload)
	}

	err = svc.Trigger(t.Context(), models.SecretModified{Scope: models.Scope{ProjectID: project, Environment: "dev", EnvironmentName: "Development", SecretPath: ptrTo("/")}})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(sender.bodies["https://fail.example.com"], `"text":"A secret value has been added or modified."`) {
		t.Fatalf("slack body %s", sender.bodies["https://fail.example.com"])
	}
	failed, _ := st.FindByID(t.Context(), failing.ID())
	if *failed.Record().LastStatus != "failed" || *failed.Record().LastRunErrorMessage != "connection refused" {
		t.Fatalf("failed status %+v", failed.Record())
	}
	if last := auditLog.entries[len(auditLog.entries)-1]; last["status"] != "failed" {
		t.Fatalf("audit %v", last)
	}
}

func TestNotificationBodies(t *testing.T) {
	rotation := models.SecretRotationFailed{Scope: models.Scope{ProjectID: "p", ProjectName: "P", Environment: "dev", EnvironmentName: "Dev"},
		RotationName: ptrTo("rot"), TriggeredManually: ptrTo(true)}
	teams := mustJSON(t, rotation.Body(models.TypeMicrosoftTeams))
	if !strings.Contains(teams, `"contentUrl":null`) || !strings.Contains(teams, `{"title":"Triggered Manually","value":"Yes"}`) {
		t.Fatalf("teams rotation body %s", teams)
	}
	honey := models.HoneyTokenTriggered{Scope: models.Scope{ProjectID: "p", ProjectName: "P", Environment: "dev", EnvironmentName: "Dev"},
		HoneyTokenName: "trap", HoneyTokenType: "aws", EventName: "GetCallerIdentity", AWSRegion: "us-east-1",
		Details: []models.HoneyTokenDetail{{Label: "User Agent", Value: "curl"}}}
	general := mustJSON(t, honey.Body(models.TypeGeneral))
	if !strings.Contains(general, `"sourceIp":"Unknown"`) || strings.Contains(general, "User Agent") {
		t.Fatalf("general honey token body %s", general)
	}
	slack := mustJSON(t, honey.Body(models.TypeSlack))
	if !strings.Contains(slack, `"color":"#FF0000"`) || !strings.Contains(slack, `{"title":"User Agent","value":"curl","short":false}`) {
		t.Fatalf("slack honey token body %s", slack)
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}
