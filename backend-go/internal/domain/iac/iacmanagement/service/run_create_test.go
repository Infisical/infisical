package service_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"testing"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/github"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/models"
	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
)

func TestStartRunRefusesProjectWithoutRepository(t *testing.T) {
	e := newEnv(t)
	stack := e.createStack(t, "network")
	_, err := e.svc(operator).StartRun(context.Background(), e.user, store.StackRef{ProjectID: projectID, StackID: stack.ID()},
		models.RunKindPlanAndApply, "", nil)
	assertStatus(t, err, 400, "Connect a GitHub repository in the project's settings before starting a run.")
	assertNoRuns(t, e, stack)
}

func TestStartRunRefusesViewerAndQueuesNothing(t *testing.T) {
	e := newEnv(t)
	stack := e.createStack(t, "network")
	if _, err := e.svc(operator).ConnectRepository(context.Background(), e.user, projectID, repositorySettings); err != nil {
		t.Fatal(err)
	}
	e.github.branches["main"] = github.BranchHead{CommitSha: "0123456789abcdef0123456789abcdef01234567", Message: "init"}
	_, err := e.svc(viewer).StartRun(context.Background(), e.user, store.StackRef{ProjectID: projectID, StackID: stack.ID()},
		models.RunKindPlanAndApply, "", nil)
	assertStatus(t, err, 403, "")
	assertNoRuns(t, e, stack)
}

func TestRetryRunRefusesUnfinishedAndMissingRun(t *testing.T) {
	e := newEnv(t)
	stack := e.createStack(t, "network")
	run := insertRun(t, e, stack)
	ref := store.StackRef{ProjectID: projectID, StackID: stack.ID()}
	_, err := e.svc(operator).RetryRun(context.Background(), e.user, ref, run.ID())
	assertStatus(t, err, 409, "The run has not ended yet. Cancel it before retrying.")

	_, err = e.svc(operator).RetryRun(context.Background(), e.user, ref, "00000000-0000-4000-8000-000000000001")
	assertStatus(t, err, 404, "Run '00000000-0000-4000-8000-000000000001' not found")
}

func TestVerifyWebhookSignature(t *testing.T) {
	e := newEnv(t)
	body := []byte(`{"zen":"ok"}`)
	mac := hmac.New(sha256.New, []byte(e.github.secret))
	mac.Write(body)
	signature := "sha256=" + hex.EncodeToString(mac.Sum(nil))
	if err := e.svc(operator).VerifyWebhookSignature(context.Background(), signature, body); err != nil {
		t.Fatalf("valid signature refused: %v", err)
	}
	err := e.svc(operator).VerifyWebhookSignature(context.Background(), signature, []byte(`{"zen":"tampered"}`))
	assertStatus(t, err, 401, "Invalid webhook signature")

	e.github.secret = ""
	err = e.svc(operator).VerifyWebhookSignature(context.Background(), signature, body)
	assertStatus(t, err, 401, "Invalid webhook signature")
}

func TestReceiveWebhookIgnoresUnconnectedRepository(t *testing.T) {
	e := newEnv(t)
	stack := e.createStack(t, "network")
	runs, err := e.svc(operator).ReceiveWebhook(context.Background(), &models.VcsEvent{
		Kind: models.VcsEventPush, InstallationID: "42", Repository: "acme/other", Branch: "main",
		CommitSha: "0123456789abcdef0123456789abcdef01234567",
	})
	if err != nil || len(runs) != 0 {
		t.Fatalf("runs = %v, err = %v", runs, err)
	}
	assertNoRuns(t, e, stack)
}

func assertNoRuns(t *testing.T, e *env, stack *models.Stack) {
	t.Helper()
	active, err := e.fake.Stores().Runs.CountActive(context.Background(), stack.ID(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if active != 0 {
		t.Fatalf("stack has %d unfinished runs, want none", active)
	}
}
