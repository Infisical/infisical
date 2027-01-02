package service_test

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
	pkisynctest "github.com/infisical/api/internal/domain/certificates/pkisync/testing"
	"github.com/infisical/api/internal/platform/queue"
)

func TestTriggerSync_MarksPendingAndQueues(t *testing.T) {
	f := setupCertificates(t, false)
	failed, message := "failed", "boom"
	f.sync.LastSync.Status, f.sync.LastSync.Message = &failed, &message
	f.store.AddSync(f.sync)

	got, err := f.svc.TriggerSync(t.Context(), actor, f.sync.ID)
	require.NoError(t, err)
	require.Equal(t, "PKI sync job added to queue successfully", got)
	s, err := f.store.FindByID(t.Context(), f.sync.ID)
	require.NoError(t, err)
	require.Equal(t, "pending", *s.LastSync.Status)
	require.Nil(t, s.LastSync.Message)
	require.Equal(t, []string{queue.JobPkiSyncSyncCertificates}, jobNames(f.queue))
}

func TestTriggers_Rejections_LeaveStateUnchanged(t *testing.T) {
	f := setupCertificates(t, false)
	failed := "failed"
	f.sync.LastSync.Status = &failed
	f.store.AddSync(f.sync)
	missing := uuid.New()

	_, err := f.svc.TriggerSync(t.Context(), actor, missing)
	requireError(t, err, 404, "PKI sync not found")
	_, err = f.svc.TriggerImport(t.Context(), actor, f.sync.ID)
	requireError(t, err, 400, "Certificate import is not supported for azure-key-vault PKI sync destination")
	nutanix := pkisynctest.NewSync("project", "nutanix", models.DestNutanixPrismCentral, time.Now())
	f.store.AddSync(nutanix)
	_, err = f.svc.TriggerRemove(t.Context(), actor, nutanix.ID)
	requireError(t, err, 400, "Certificate removal is not supported for nutanix-prism-central PKI sync destination")

	f.perms.appAllowed = false
	_, err = f.svc.TriggerSync(t.Context(), actor, f.sync.ID)
	requireError(t, err, 403, "User has insufficient privileges")
	_, err = f.svc.TriggerRemove(t.Context(), actor, f.sync.ID)
	requireError(t, err, 403, "User has insufficient privileges")

	s, err := f.store.FindByID(t.Context(), f.sync.ID)
	require.NoError(t, err)
	require.Equal(t, "failed", *s.LastSync.Status)
	require.Empty(t, f.queue.jobs)
}

func TestTriggerRemove_QueuesAndNoDestinationImports(t *testing.T) {
	f := setupCertificates(t, false)
	acm := pkisynctest.NewSync("project", "acm", models.DestAwsCertificateManager, time.Now())
	acm.ApplicationID = &f.app.ID
	f.store.AddSync(acm)

	_, err := f.svc.TriggerImport(t.Context(), actor, acm.ID)
	requireError(t, err, 400, "Certificate import is not supported for aws-certificate-manager PKI sync destination")
	got, err := f.svc.TriggerRemove(t.Context(), actor, f.sync.ID)
	require.NoError(t, err)
	require.Equal(t, "PKI sync remove job added to queue successfully", got)
	require.Contains(t, jobNames(f.queue), queue.JobPkiSyncRemoveCertificates)
}

func jobNames(q *recordedQueue) []string {
	var out []string
	for _, j := range q.jobs {
		out = append(out, j.name)
	}
	return out
}
