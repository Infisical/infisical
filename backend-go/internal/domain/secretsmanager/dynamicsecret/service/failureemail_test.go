package service

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/queue"
)

func failureEmailJob(t *testing.T, leaseID uuid.UUID) *queue.Job {
	t.Helper()
	payload, err := json.Marshal(failureEmailPayload{LeaseID: leaseID.String()})
	if err != nil {
		t.Fatal(err)
	}
	return &queue.Job{ID: "job", Queue: queue.QueueDynamicSecretLeaseRevocationFailedEmail, Name: queue.JobDynamicSecretLeaseRevocationFailedEmail, Payload: payload, MaxAttempts: 3}
}

func TestFailureEmailGoesToProjectAdmins(t *testing.T) {
	h := newHarness(t)
	lease := h.addLease(t, "user-1")
	lease.MarkRevocationFailed("permission denied - Retrying automatically")
	if _, err := h.store.Fake.SaveLease(context.Background(), lease); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.HandleFailureEmailJob(context.Background(), failureEmailJob(t, lease.ID())); err != nil {
		t.Fatal(err)
	}
	if len(h.mailer.sent) != 1 {
		t.Fatalf("sent %d emails", len(h.mailer.sent))
	}
	sent := h.mailer.sent[0]
	subs := sent.Substitutions.(map[string]any)
	want := "https://app.example.com/organizations/" + h.actor.OrgID.String() + "/projects/secret-management/" + h.folder.ProjectID +
		"/overview?search=db&secretPath=%2F&environments=dev&filterBy=dynamic&dynamicSecretId=" + h.ds.ID().String()
	if sent.SubjectLine != "Dynamic Secret Lease Revocation Failed" || sent.Recipients[0] != "admin@example.com" ||
		subs["dynamicSecretLeaseUrl"] != want || subs["errorMessage"] != "permission denied - Retrying automatically" {
		t.Fatalf("got %+v", sent)
	}
}

func TestFailureEmailSkipsDeletedLease(t *testing.T) {
	h := newHarness(t)
	if err := h.svc.HandleFailureEmailJob(context.Background(), failureEmailJob(t, uuid.New())); err != nil || len(h.mailer.sent) != 0 {
		t.Fatalf("err %v, sent %d", err, len(h.mailer.sent))
	}
}

func TestEncodeURIComponent(t *testing.T) {
	if got := encodeURIComponent("/a b/(x)!*'~"); got != "%2Fa%20b%2F(x)!*'~" {
		t.Fatalf("got %q", got)
	}
}
