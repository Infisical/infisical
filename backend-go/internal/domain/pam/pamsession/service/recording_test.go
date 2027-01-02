package service_test

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
	"github.com/infisical/api/internal/domain/pam/pamsession/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type postgresRecordings struct{}

func (postgresRecordings) Resolve(context.Context, uuid.UUID) (*service.RecordingConfig, error) {
	return &service.RecordingConfig{Backend: models.StoragePostgres}, nil
}

type auditRecorder struct{ events []audit.EventType }

func (a *auditRecorder) Record(_ context.Context, _ *auth.Identity, in *audit.RecordInput) {
	a.events = append(a.events, in.Event.Type)
}

type recordingFixture struct {
	gateway    *auth.Identity
	session    models.Record
	sessionKey []byte
	token      string
}

func (e *env) recordingSession(t *testing.T) recordingFixture {
	t.Helper()
	gw := uuid.New()
	s := e.put(func(r *models.Record) { r.GatewayID = &gw; r.Status = models.StatusStarting })
	fetched, err := e.svc.CredentialsForGateway(context.Background(), gw, uuid.New(), s.ID)
	if err != nil {
		t.Fatal(err)
	}
	key, _ := base64.StdEncoding.DecodeString(fetched.Recording.SessionKey)
	rec, _ := e.store.Get(s.ID)
	return recordingFixture{
		gateway: &auth.Identity{Actor: auth.ActorTypeGateway, ActorID: gw, OrgID: uuid.New(), AuthMode: auth.AuthModeGatewayAccessToken},
		session: rec, sessionKey: key, token: fetched.Recording.UploadToken,
	}
}

func (f recordingFixture) chunk(t *testing.T, index int, plaintext string) service.RecordChunkInput {
	t.Helper()
	iv := make([]byte, 12)
	_, _ = rand.Read(iv)
	ciphertext, err := models.EncryptChunk(f.sessionKey, models.ChunkLocation{
		ProjectID: f.session.ProjectID, SessionID: f.session.ID, ChunkIndex: index, StorageBackend: models.StoragePostgres,
	}, iv, []byte(plaintext))
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(ciphertext)
	return service.RecordChunkInput{
		SessionID: f.session.ID, ChunkIndex: index, EndElapsedMs: 10, CiphertextSHA256: base64.StdEncoding.EncodeToString(sum[:]),
		CiphertextBytes: int64(len(ciphertext)), IV: base64.StdEncoding.EncodeToString(iv), Ciphertext: ciphertext, UploadToken: f.token,
	}
}

func (e *env) assertNoChunk(t *testing.T, sessionID uuid.UUID, index int) {
	t.Helper()
	if c, _ := e.chunks.FindByIndex(context.Background(), sessionID, index); c != nil {
		t.Fatalf("chunk %d stored", index)
	}
}

func TestRecordChunkRejections(t *testing.T) {
	e := newEnv(t)
	f := e.recordingSession(t)
	ctx := context.Background()
	in := f.chunk(t, 0, `[]`)

	_, err := e.svc.RecordChunk(ctx, userActor(uuid.New()), in)
	assertErr(t, err, 403, "Only gateways can perform this action")

	other := *f.gateway
	other.ActorID = uuid.New()
	_, err = e.svc.RecordChunk(ctx, &other, in)
	assertErr(t, err, 403, "Gateway not authorized for this session")

	missing := in
	missing.SessionID = uuid.New()
	_, err = e.svc.RecordChunk(ctx, f.gateway, missing)
	assertErr(t, err, 404, "Session "+missing.SessionID.String()+" not found")

	badToken := in
	badToken.UploadToken = base64.StdEncoding.EncodeToString(make([]byte, 32))
	_, err = e.svc.RecordChunk(ctx, f.gateway, badToken)
	if err == nil || !strings.Contains(err.Error(), service.InvalidUploadTokenMessage) {
		t.Fatalf("bad token: %v", err)
	}

	badIV := in
	badIV.IV = base64.StdEncoding.EncodeToString(make([]byte, 8))
	_, err = e.svc.RecordChunk(ctx, f.gateway, badIV)
	assertErr(t, err, 400, "iv must be 12 bytes (AES-GCM standard)")

	notBase64 := in
	notBase64.IV = "!!"
	_, err = e.svc.RecordChunk(ctx, f.gateway, notBase64)
	assertErr(t, err, 400, "Invalid base64 in chunk metadata")

	noBody := in
	noBody.Ciphertext = nil
	_, err = e.svc.RecordChunk(ctx, f.gateway, noBody)
	assertErr(t, err, 400, "Postgres backend requires the ciphertext bytes to be POSTed inline")

	mismatch := in
	mismatch.CiphertextBytes++
	_, err = e.svc.RecordChunk(ctx, f.gateway, mismatch)
	assertErr(t, err, 400, "Declared ciphertextBytes does not match body length [declared="+itoa(in.CiphertextBytes+1)+", actual="+itoa(in.CiphertextBytes)+"]")

	e.assertNoChunk(t, f.session.ID, 0)
}

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

func TestRecordChunkStoresOnceAndPlaysBack(t *testing.T) {
	e := newEnv(t)
	f := e.recordingSession(t)
	ctx := context.Background()
	in := f.chunk(t, 0, `[{"type":"input","data":"ls"}]`)

	recorded, err := e.svc.RecordChunk(ctx, f.gateway, in)
	if err != nil || recorded.StorageBackend != models.StoragePostgres {
		t.Fatalf("record: %v", err)
	}
	if _, err := e.svc.RecordChunk(ctx, f.gateway, in); err != nil {
		t.Fatalf("duplicate: %v", err)
	}
	second := f.chunk(t, 1, `[]`)
	if _, err := e.svc.RecordChunk(ctx, f.gateway, second); err != nil {
		t.Fatal(err)
	}
	if count, _ := e.counts.GetItem(ctx, "pam-postgres-recording-bytes-session:"+f.session.ID.String()); count != itoa(in.CiphertextBytes+second.CiphertextBytes) {
		t.Fatalf("byte count %q", count)
	}

	viewer := userActor(uuid.New())
	playback, err := e.svc.Playback(ctx, viewer, f.session.ID)
	if err != nil {
		t.Fatal(err)
	}
	if playback.SessionComplete || len(playback.Chunks) != 2 || playback.SessionKey != base64.StdEncoding.EncodeToString(f.sessionKey) || playback.PlaybackLinkError != nil {
		t.Fatalf("playback %+v", playback)
	}
	body, err := e.svc.ChunkCiphertext(ctx, viewer, f.session.ID, 0)
	if err != nil || string(body) != string(in.Ciphertext) {
		t.Fatalf("ciphertext: %v", err)
	}
	_, err = e.svc.ChunkCiphertext(ctx, viewer, f.session.ID, 7)
	assertErr(t, err, 404, "Chunk 7 not found")

	session, _ := e.store.FindByID(ctx, f.session.ID)
	events, err := e.svc.ReadChunkEvents(ctx, session.Session, 0)
	if err != nil || events == nil || len(events.Events) != 1 {
		t.Fatalf("events %v %+v", err, events)
	}
}

func TestPlaybackRefusals(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	unrecorded := e.put(nil)
	_, err := e.svc.Playback(ctx, userActor(uuid.New()), unrecorded.ID)
	assertErr(t, err, 404, "No recording available for session "+unrecorded.ID.String())

	other := e.put(func(r *models.Record) { r.ProjectID = "other" })
	_, err = e.svc.Playback(ctx, userActor(uuid.New()), other.ID)
	assertErr(t, err, 404, "Session "+other.ID.String()+" not found")

	e.perm.denyWith = errutil.PermissionDenied("view-sessions", "pam-resource", []any{})
	_, err = e.svc.ChunkCiphertext(ctx, userActor(uuid.New()), unrecorded.ID, 0)
	assertErr(t, err, 403, "You are not allowed to view-sessions on pam-resource")
}

func TestRecordChunkOverLimitEndsSession(t *testing.T) {
	e := newEnv(t)
	f := e.recordingSession(t)
	ctx := context.Background()
	_, _ = e.counts.SetItemWithExpiryNX(ctx, "pam-postgres-recording-bytes-session:"+f.session.ID.String(), time.Hour, itoa(models.MaxPostgresBytesPerSession))

	_, err := e.svc.RecordChunk(ctx, f.gateway, f.chunk(t, 0, `[]`))
	var apiErr *errutil.Error
	if !asErr(err, &apiErr) || apiErr.Status != 400 || apiErr.Name != "PAM_RECORDING_SESSION_STORAGE_EXCEEDED" ||
		apiErr.Message != "Session recording reached the 10 GB limit for recordings stored in Infisical, so the session was ended [sessionId="+f.session.ID.String()+"]" {
		t.Fatalf("got %v", err)
	}
	if got, _ := e.store.Get(f.session.ID); got.Status != models.StatusTerminated {
		t.Fatalf("status %s", got.Status)
	}
	if len(e.rec.terminated) != 1 || len(e.rec.cancelled) != 1 || len(e.audit.events) != 1 || e.audit.events[0] != audit.EventTypePamSessionTerminate {
		t.Fatalf("side effects %+v %+v", e.rec, e.audit)
	}
	e.assertNoChunk(t, f.session.ID, 0)
}

func asErr(err error, target **errutil.Error) bool { return errors.As(err, target) }
