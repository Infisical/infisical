package codesigningtest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/store"
)

// Fixtures create the rows the contract reads: real rows for Postgres, seeded values for the fake.
type Fixtures struct {
	NewProject   func(t *testing.T) (projectID string, orgID uuid.UUID)
	NewSigner    func(t *testing.T, rec models.Record) models.Record
	NewOperation func(t *testing.T, op models.Operation) models.Operation
	// NewSignerRequest stores a signing approval request on a signer and returns its id.
	NewSignerRequest func(t *testing.T, in SignerRequestFixture) uuid.UUID
}

// RunStoreContract is the behavior every store.Store must have.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	t.Helper()
	ctx := t.Context()
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

	t.Run("signer requests", func(t *testing.T) { runRequestContract(t, s, fx) })

	newSigner := func(t *testing.T, projectID, name string, status models.Status, createdAt time.Time) models.Record {
		t.Helper()
		return fx.NewSigner(t, models.Record{ProjectID: projectID, Name: name, Status: status, CreatedAt: createdAt, UpdatedAt: createdAt})
	}

	t.Run("find by id carries the owner organization", func(t *testing.T) {
		project, org := fx.NewProject(t)
		rec := newSigner(t, project, "release", models.StatusActive, base)
		got, err := s.FindByID(ctx, rec.ID)
		if err != nil || got == nil {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if got.Name() != "release" || got.ProjectID() != project || !got.InOrg(org) || got.Status() != models.StatusActive {
			t.Fatalf("unexpected signer: %+v", got.Record())
		}
		detail, err := s.FindDetail(ctx, rec.ID)
		if err != nil || detail == nil || detail.Signer.ID() != rec.ID || detail.HasOpenCertificateRequest {
			t.Fatalf("FindDetail: %+v %v", detail, err)
		}
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		id := uuid.New()
		if got, err := s.FindByID(ctx, id); got != nil || err != nil {
			t.Fatalf("FindByID: %+v %v", got, err)
		}
		if got, err := s.FindDetail(ctx, id); got != nil || err != nil {
			t.Fatalf("FindDetail: %+v %v", got, err)
		}
		if got, err := s.LatestIssuanceRequest(ctx, id); got != nil || err != nil {
			t.Fatalf("LatestIssuanceRequest: %+v %v", got, err)
		}
		if got, err := s.UnsettledRevocation(ctx, id); got != nil || err != nil {
			t.Fatalf("UnsettledRevocation: %+v %v", got, err)
		}
		if got, err := s.FindOperation(ctx, id); got != nil || err != nil {
			t.Fatalf("FindOperation: %+v %v", got, err)
		}
		missing := models.Restore(&models.Record{ID: id, Name: "x", Status: models.StatusDisabled})
		if got, err := s.UpdateSettings(ctx, missing); got != nil || err != nil {
			t.Fatalf("UpdateSettings: %+v %v", got, err)
		}
		if got, err := s.UpdateStatusUnlessRevoked(ctx, missing); got != nil || err != nil {
			t.Fatalf("UpdateStatusUnlessRevoked: %+v %v", got, err)
		}
	})

	t.Run("list filters, orders and pages a project's signers", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		other, _ := fx.NewProject(t)
		alpha := newSigner(t, project, "alpha", models.StatusActive, base)
		beta := newSigner(t, project, "beta", models.StatusDisabled, base.Add(time.Hour))
		gamma := newSigner(t, project, "gamma_1", models.StatusActive, base.Add(2*time.Hour))
		newSigner(t, other, "alpha", models.StatusActive, base)

		names := func(items []models.ListItem) []string {
			out := make([]string, len(items))
			for i, item := range items {
				out[i] = item.Signer.Name()
			}
			return out
		}
		expect := func(t *testing.T, q store.ListQuery, want ...string) {
			t.Helper()
			items, err := s.List(ctx, project, &q)
			if err != nil {
				t.Fatal(err)
			}
			if got := names(items); len(got) != len(want) || (len(want) > 0 && !equal(got, want)) {
				t.Fatalf("List(%+v) = %v, want %v", q, got, want)
			}
			count, err := s.Count(ctx, project, &store.ListQuery{Search: q.Search, SignerIDs: q.SignerIDs})
			if err != nil {
				t.Fatal(err)
			}
			if q.Offset == 0 && q.Limit >= count && count != len(want) {
				t.Fatalf("Count(%+v) = %d, want %d", q, count, len(want))
			}
		}

		expect(t, store.ListQuery{Limit: 20, OrderBy: store.OrderByCreatedAt, Descending: true}, "gamma_1", "beta", "alpha")
		expect(t, store.ListQuery{Limit: 20, OrderBy: store.OrderByName}, "alpha", "beta", "gamma_1")
		expect(t, store.ListQuery{Offset: 1, Limit: 1, OrderBy: store.OrderByName}, "beta")
		expect(t, store.ListQuery{Limit: 20, Search: "ET", OrderBy: store.OrderByName}, "beta")
		expect(t, store.ListQuery{Limit: 20, Search: "a_", OrderBy: store.OrderByName}, "gamma_1")
		expect(t, store.ListQuery{Limit: 20, SignerIDs: []uuid.UUID{alpha.ID, gamma.ID}, OrderBy: store.OrderByName}, "alpha", "gamma_1")
		expect(t, store.ListQuery{Limit: 20, SignerIDs: []uuid.UUID{}, OrderBy: store.OrderByName})
		_ = beta
	})

	t.Run("update settings writes name, description and renewal window only", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		rec := newSigner(t, project, "before", models.StatusActive, base)
		signer := models.Restore(&rec)
		description, renew := "notes", 14
		if err := signer.Edit(models.Change{
			Name:            ptr("after"),
			Description:     models.Nullable[string]{Set: true, Value: &description},
			RenewBeforeDays: models.Nullable[int]{Set: true, Value: &renew},
		}); err != nil {
			t.Fatal(err)
		}
		updated, err := s.UpdateSettings(ctx, signer)
		if err != nil || updated == nil {
			t.Fatalf("UpdateSettings: %+v %v", updated, err)
		}
		got := updated.Record()
		if got.Name != "after" || *got.Description != "notes" || *got.CertificateRenewBeforeDays != 14 || got.Status != models.StatusActive {
			t.Fatalf("unexpected record: %+v", got)
		}
	})

	t.Run("status updates skip revoked signers", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		active := newSigner(t, project, "active", models.StatusActive, base)
		signer := models.Restore(&active)
		if _, err := signer.Disable(""); err != nil {
			t.Fatal(err)
		}
		updated, err := s.UpdateStatusUnlessRevoked(ctx, signer)
		if err != nil || updated == nil || updated.Status() != models.StatusDisabled {
			t.Fatalf("UpdateStatusUnlessRevoked: %+v %v", updated, err)
		}
		for _, status := range []models.Status{models.StatusRevoked, models.StatusRevocationPending} {
			rec := newSigner(t, project, string(status), status, base)
			next := rec
			next.Status = models.StatusDisabled
			got, err := s.UpdateStatusUnlessRevoked(ctx, models.Restore(&next))
			if got != nil || err != nil {
				t.Fatalf("UpdateStatusUnlessRevoked(%s): %+v %v", status, got, err)
			}
			stored, err := s.FindByID(ctx, rec.ID)
			if err != nil || stored.Status() != status {
				t.Fatalf("status changed to %s", stored.Status())
			}
		}
	})

	t.Run("operations list newest first and filter by status", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		signer := newSigner(t, project, "ops", models.StatusActive, base)
		otherSigner := newSigner(t, project, "ops-other", models.StatusActive, base)
		newOp := func(signerID uuid.UUID, status models.OperationStatus, at time.Time) models.Operation {
			return fx.NewOperation(t, models.Operation{
				SignerID: signerID, ProjectID: project, Status: status, SigningAlgorithm: "RSA_PKCS1_V1_5_SHA256",
				DataHash: "abc", ActorType: "identity", ActorID: uuid.New(), ActorName: ptr("ci"), CreatedAt: at,
			})
		}
		first := newOp(signer.ID, models.OperationSuccess, base)
		second := newOp(signer.ID, models.OperationFailed, base.Add(time.Minute))
		third := newOp(signer.ID, models.OperationSuccess, base.Add(2*time.Minute))
		foreign := newOp(otherSigner.ID, models.OperationSuccess, base)

		ops, err := s.ListOperations(ctx, signer.ID, &store.OperationQuery{Limit: 20})
		if err != nil || len(ops) != 3 || ops[0].ID != third.ID || ops[1].ID != second.ID || ops[2].ID != first.ID {
			t.Fatalf("ListOperations: %+v %v", ops, err)
		}
		success := models.OperationSuccess
		ops, err = s.ListOperations(ctx, signer.ID, &store.OperationQuery{Offset: 1, Limit: 20, Status: &success})
		if err != nil || len(ops) != 1 || ops[0].ID != first.ID {
			t.Fatalf("ListOperations(success, offset 1): %+v %v", ops, err)
		}
		if n, err := s.CountOperations(ctx, signer.ID, nil); err != nil || n != 3 {
			t.Fatalf("CountOperations: %d %v", n, err)
		}
		if n, err := s.CountOperations(ctx, signer.ID, &success); err != nil || n != 2 {
			t.Fatalf("CountOperations(success): %d %v", n, err)
		}
		got, err := s.FindOperation(ctx, foreign.ID)
		if err != nil || got == nil || got.SignerID != otherSigner.ID || *got.ActorName != "ci" || got.DataHash != "abc" {
			t.Fatalf("FindOperation: %+v %v", got, err)
		}
	})
	t.Run("create operation and mark signed", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		signer := newSigner(t, project, "signing", models.StatusActive, base)
		op := models.Operation{
			SignerID: signer.ID, ProjectID: project, Status: models.OperationSuccess, SigningAlgorithm: "ECDSA_SHA_256",
			DataHash: "def", ActorType: "user", ActorID: uuid.New(), ClientMetadata: []byte(`{"sourceIp":"10.0.0.1"}`),
		}
		if err := s.CreateOperation(ctx, &op); err != nil || op.ID == uuid.Nil {
			t.Fatalf("CreateOperation: %+v %v", op, err)
		}
		got, err := s.FindOperation(ctx, op.ID)
		if err != nil || got == nil || got.Status != models.OperationSuccess || got.DataHash != "def" || got.ActorName != nil {
			t.Fatalf("FindOperation after create: %+v %v", got, err)
		}
		at := base.Add(time.Hour)
		if err := s.MarkSigned(ctx, signer.ID, at); err != nil {
			t.Fatalf("MarkSigned: %v", err)
		}
		found, err := s.FindByID(ctx, signer.ID)
		if err != nil || found == nil || found.Record().LastSignedAt == nil || !found.Record().LastSignedAt.Equal(at) {
			t.Fatalf("lastSignedAt after MarkSigned: %+v %v", found, err)
		}
		if n, err := s.CountApprovalPolicySteps(ctx, uuid.New()); err != nil || n != 0 {
			t.Fatalf("CountApprovalPolicySteps(unknown): %d %v", n, err)
		}
	})
	t.Run("activity counts settled operations per period", func(t *testing.T) {
		project, _ := fx.NewProject(t)
		signer := newSigner(t, project, "activity", models.StatusActive, base)
		other := newSigner(t, project, "activity-other", models.StatusActive, base)
		at := time.Now().UTC().Add(-time.Minute)
		for _, op := range []struct {
			signerID uuid.UUID
			status   models.OperationStatus
		}{{signer.ID, models.OperationSuccess}, {signer.ID, models.OperationDenied}, {signer.ID, models.OperationPending}, {other.ID, models.OperationFailed}} {
			fx.NewOperation(t, models.Operation{
				SignerID: op.signerID, ProjectID: project, Status: op.status, SigningAlgorithm: "ECDSA_SHA_256",
				DataHash: "abc", ActorType: "user", ActorID: uuid.New(), CreatedAt: at,
			})
		}
		w := models.NewActivityWindow(models.ActivityRangeSevenDays, time.Now())
		today := at.Format("2006-01-02")
		trend, err := s.ActivityTrend(ctx, project, nil, w)
		if err != nil || trend[today] != (models.ActivityCount{Success: 1, Failed: 2}) {
			t.Fatalf("ActivityTrend: %+v %v", trend, err)
		}
		trend, err = s.ActivityTrend(ctx, project, []uuid.UUID{other.ID}, w)
		if err != nil || trend[today] != (models.ActivityCount{Failed: 1}) {
			t.Fatalf("ActivityTrend(other): %+v %v", trend, err)
		}
		rows, err := s.ActivityBySigner(ctx, project, []uuid.UUID{signer.ID}, w)
		if err != nil || len(rows) != 1 || rows[0].SignerID != signer.ID || rows[0].Period != today || rows[0].ActivityCount != (models.ActivityCount{Success: 1, Failed: 1}) {
			t.Fatalf("ActivityBySigner: %+v %v", rows, err)
		}
		monthly := models.NewActivityWindow(models.ActivityRangeSixMonths, time.Now())
		rows, err = s.ActivityBySigner(ctx, project, nil, monthly)
		if err != nil || len(rows) != 2 || rows[0].Period != at.Format("2006-01") {
			t.Fatalf("ActivityBySigner(monthly): %+v %v", rows, err)
		}
		names, err := s.SignerNames(ctx, project, []uuid.UUID{other.ID})
		if err != nil || len(names) != 1 || names[0].Name != "activity-other" {
			t.Fatalf("SignerNames: %+v %v", names, err)
		}
		if names, err = s.SignerNames(ctx, project, nil); err != nil || len(names) != 2 {
			t.Fatalf("SignerNames(all): %+v %v", names, err)
		}
	})
}

func equal(a, b []string) bool {
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func ptr[T any](v T) *T {
	return &v
}
