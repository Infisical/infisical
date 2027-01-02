package service_test

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/service"
)

type fakeActivity struct {
	targets []service.ActivityTarget
	queued  []service.ActivityExportJob
	rows    []service.ActivityStreamEvent
}

func (f *fakeActivity) ListActivityTargets(context.Context, uuid.UUID) ([]service.ActivityTarget, error) {
	return f.targets, nil
}

func (f *fakeActivity) EnqueueActivity(_ context.Context, rows []service.ActivityStreamEvent) error {
	f.rows = append(f.rows, rows...)
	return nil
}

func (f *fakeActivity) QueueActivityExport(_ context.Context, job service.ActivityExportJob) error {
	f.queued = append(f.queued, job)
	return nil
}

func (e *env) withActivity(enabled bool, targets ...service.ActivityTarget) *fakeActivity {
	f := &fakeActivity{targets: targets}
	e.deps.ActivityExportEnabled = enabled
	e.deps.ActivityStreams = f
	e.deps.ActivityQueue = f
	return f
}

func TestQueueChunkExportOnlyWithActivityStreams(t *testing.T) {
	ctx := context.Background()
	org, session := uuid.New(), uuid.New()

	e := newEnv(t)
	off := e.withActivity(false, service.ActivityTarget{StreamID: uuid.New()})
	if err := e.svc.QueueChunkExport(ctx, org, session, 0); err != nil || len(off.queued) != 0 {
		t.Fatalf("queued with streams disabled: %v %v", err, off.queued)
	}
	none := e.withActivity(true)
	if err := e.svc.QueueChunkExport(ctx, org, session, 0); err != nil || len(none.queued) != 0 {
		t.Fatalf("queued without a target: %v %v", err, none.queued)
	}
	on := e.withActivity(true, service.ActivityTarget{StreamID: uuid.New()})
	if err := e.svc.QueueChunkExport(ctx, org, session, 3); err != nil || len(on.queued) != 1 ||
		on.queued[0] != (service.ActivityExportJob{OrgID: org, SessionID: session, ChunkIndex: 3}) {
		t.Fatalf("queued %v %v", err, on.queued)
	}
}

func TestExportChunkActivityToEachStream(t *testing.T) {
	e := newEnv(t)
	f := e.recordingSession(t)
	ctx := context.Background()
	in := f.chunk(t, 0, `[{"timestamp":"2026-01-01T12:00:00.000Z","input":"SELECT secret FROM vault","output":"hunter2"}]`)
	if _, err := e.svc.RecordChunk(ctx, f.gateway, in); err != nil {
		t.Fatal(err)
	}
	full, redacted := uuid.New(), uuid.New()
	streams := e.withActivity(true,
		service.ActivityTarget{StreamID: full, IncludeOutput: true},
		service.ActivityTarget{StreamID: redacted})

	job := service.ActivityExportJob{OrgID: uuid.New(), SessionID: f.session.ID, ChunkIndex: 0}
	if err := e.svc.ExportChunkActivity(ctx, job, false); err != nil {
		t.Fatal(err)
	}
	if len(streams.rows) != 2 || streams.rows[0].EventID != streams.rows[1].EventID {
		t.Fatalf("rows %+v", streams.rows)
	}
	for _, row := range streams.rows {
		metadata := row.Payload["eventMetadata"].(map[string]any)
		_, hasOutput := metadata["output"]
		if metadata["query"] != "SELECT secret FROM vault" || hasOutput != (row.Target.StreamID == full) {
			t.Fatalf("stream %s got %v", row.Target.StreamID, metadata)
		}
	}
}

func TestExportChunkActivitySkipsWindowsSessions(t *testing.T) {
	e := newEnv(t)
	f := e.recordingSession(t)
	ctx := context.Background()
	if _, err := e.svc.RecordChunk(ctx, f.gateway, f.chunk(t, 0, `[{"input":"x"}]`)); err != nil {
		t.Fatal(err)
	}
	listed, _ := e.store.FindByID(ctx, f.session.ID)
	rec := listed.Session.Record()
	rec.AccountType = "windows"
	e.store.Put(rec)
	streams := e.withActivity(true, service.ActivityTarget{StreamID: uuid.New(), IncludeOutput: true})
	if err := e.svc.ExportChunkActivity(ctx, service.ActivityExportJob{SessionID: f.session.ID}, false); err != nil || len(streams.rows) != 0 {
		t.Fatalf("exported windows activity: %v %v", err, streams.rows)
	}
}

func TestExportChunkActivityReportsTheLastFailedAttempt(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	unrecorded := e.put(nil)
	streams := e.withActivity(true, service.ActivityTarget{StreamID: uuid.New()})
	job := service.ActivityExportJob{OrgID: uuid.New(), SessionID: unrecorded.ID, ChunkIndex: 2}

	err := e.svc.ExportChunkActivity(ctx, job, false)
	assertErr(t, err, 404, "Recording for session "+unrecorded.ID.String()+" not found")
	if len(streams.rows) != 0 {
		t.Fatalf("reported before the last attempt: %v", streams.rows)
	}
	_ = e.svc.ExportChunkActivity(ctx, job, true)
	if len(streams.rows) != 1 || streams.rows[0].Payload["eventType"] != string(models.ActivitySkipped) {
		t.Fatalf("rows %+v", streams.rows)
	}
	metadata := streams.rows[0].Payload["eventMetadata"].(map[string]any)
	if metadata["reason"] != "export-failed" || metadata["chunkIndex"] != 2 {
		t.Fatalf("metadata %v", metadata)
	}
}
