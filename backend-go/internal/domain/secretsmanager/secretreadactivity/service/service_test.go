package service_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"sort"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/service"
	secretreadactivitytest "github.com/infisical/api/internal/domain/secretsmanager/secretreadactivity/testing"
	"github.com/infisical/api/internal/platform/keystore"
)

type folders []models.Folder

func (f folders) ListProjectFolders(context.Context, string) ([]models.Folder, error) { return f, nil }

type replicas struct {
	secrets []service.SecretRef
	shared  map[string]bool
	imports []service.ImportSource
}

func (r replicas) FindSecretsInFolders(_ context.Context, folderIDs []string, sharedOnly bool) ([]service.SecretRef, error) {
	in := map[string]bool{}
	for _, id := range folderIDs {
		in[id] = true
	}
	var out []service.SecretRef
	for _, s := range r.secrets {
		if in[s.FolderID] && (!sharedOnly || r.shared[s.ID]) {
			out = append(out, s)
		}
	}
	return out, nil
}

func (r replicas) FindImportSources(context.Context, []string) ([]service.ImportSource, error) {
	return r.imports, nil
}

func ptr(s string) *string { return &s }

var tree = folders{
	{ID: "11111111-1111-1111-1111-111111111111", EnvID: "e", Environment: "dev", Name: "root"},
	{ID: "22222222-2222-2222-2222-222222222222", ParentID: ptr("11111111-1111-1111-1111-111111111111"), EnvID: "e", Environment: "dev", Name: "api"},
	{ID: "33333333-3333-3333-3333-333333333333", ParentID: ptr("11111111-1111-1111-1111-111111111111"), EnvID: "e", Environment: "dev", Name: models.ReplicationFolderPrefix + "imp", IsReserved: true},
}

const (
	actor  = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
	copyID = "cccccccc-cccc-cccc-cccc-cccccccccccc"
	source = "dddddddd-dddd-dddd-dddd-dddddddddddd"
	plain  = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee"
)

type env struct {
	svc   *service.Service
	keys  *keystore.MemoryKeyStore
	store *secretreadactivitytest.Fake
	now   time.Time
}

func newEnv(t *testing.T) *env {
	t.Helper()
	e := &env{keys: keystore.NewMemoryKeyStore(), store: secretreadactivitytest.NewFake(), now: time.Now().UTC()}
	e.svc = service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: e.store, KeyStore: e.keys, Folders: tree,
		Replicas: replicas{
			secrets: []service.SecretRef{
				{ID: copyID, FolderID: "33333333-3333-3333-3333-333333333333", Key: "DB"},
				{ID: source, FolderID: "22222222-2222-2222-2222-222222222222", Key: "DB"},
			},
			shared:  map[string]bool{source: true},
			imports: []service.ImportSource{{ID: "imp", Environment: "dev", Path: "/api"}},
		},
		Now: func() time.Time { return e.now },
	})
	return e
}

func (e *env) entries(t *testing.T) []models.StreamEntry {
	t.Helper()
	raw, err := e.keys.StreamRange(t.Context(), keystore.PrefixSecretReadActivityStream, "-", "+", 1000)
	if err != nil {
		t.Fatal(err)
	}
	var out []models.StreamEntry
	for _, entry := range raw {
		var read models.StreamEntry
		if err := json.Unmarshal([]byte(entry.Values["data"]), &read); err != nil {
			t.Fatal(err)
		}
		out = append(out, read)
	}
	return out
}

var reader = service.Reader{ActorType: "user", ActorID: actor, ProjectID: "p"}

func TestRecordRead_GatesRepeatsPerDay(t *testing.T) {
	e := newEnv(t)
	ctx := t.Context()
	e.svc.RecordRead(ctx, reader, []string{plain, source, plain}, true)
	e.svc.RecordRead(ctx, reader, []string{source, plain}, true)
	entries := e.entries(t)
	if len(entries) != 1 || len(entries[0].SecretIDs) != 2 || entries[0].SecretIDs[0] != source || !*entries[0].ReferencesExpanded {
		t.Fatalf("expected one deduplicated, sorted entry, got %+v", entries)
	}
	e.svc.RecordRead(ctx, reader, []string{source, plain}, false)
	if got := len(e.entries(t)); got != 2 {
		t.Fatalf("an unexpanded read is a different scope, got %d entries", got)
	}
	e.now = e.now.Add(24 * time.Hour)
	// The gate lives 25h, so the next day's read passes only because the key is day-stamped.
	e.svc.RecordRead(ctx, reader, []string{source, plain}, true)
	if got := len(e.entries(t)); got != 3 {
		t.Fatalf("a new day records again, got %d entries", got)
	}
}

func TestRecordRead_IgnoresUntrackedActorsAndEmptyReads(t *testing.T) {
	e := newEnv(t)
	e.svc.RecordRead(t.Context(), service.Reader{ActorType: "service", ActorID: actor, ProjectID: "p"}, []string{plain}, true)
	e.svc.RecordRead(t.Context(), reader, nil, true)
	if got := e.entries(t); len(got) != 0 {
		t.Fatalf("expected nothing recorded, got %+v", got)
	}
}

func TestRecordRead_ChunksLargeReads(t *testing.T) {
	e := newEnv(t)
	var ids []string
	for i := range 250 {
		ids = append(ids, time.Unix(int64(i), 0).Format("150405")+"-id")
	}
	e.svc.RecordRead(t.Context(), reader, ids, true)
	if got := len(e.entries(t)); got != 3 {
		t.Fatalf("expected 3 chunks of at most 100, got %d", got)
	}
}

func TestRecordBulkRead(t *testing.T) {
	t.Run("a whole-folder read records the folder and returned personal secrets", func(t *testing.T) {
		e := newEnv(t)
		e.svc.RecordBulkRead(t.Context(), reader, service.BulkRead{
			Environment: "dev", SecretPath: "/api/", Recursive: true, IncludeImports: true, ExpandSecretReferences: true,
			Secrets: []service.ReturnedSecret{{ID: plain, Personal: true}, {ID: source}, {ID: copyID, Personal: true, SecretValueHidden: true}},
		})
		entries := e.entries(t)
		if len(entries) != 2 || *entries[0].SecretPath != "/api" || !*entries[0].Recursive || entries[0].SecretIDs != nil ||
			len(entries[1].SecretIDs) != 1 || entries[1].SecretIDs[0] != plain {
			t.Fatalf("unexpected entries: %+v", entries)
		}
	})
	t.Run("a filtered read records only visible returned secrets", func(t *testing.T) {
		e := newEnv(t)
		e.svc.RecordBulkRead(t.Context(), reader, service.BulkRead{
			Environment: "dev", SecretPath: "/", IsFiltered: true, IncludeImports: true, ExpandSecretReferences: true,
			Secrets: []service.ReturnedSecret{{ID: plain}, {ID: source, SecretValueHidden: true}},
		})
		entries := e.entries(t)
		if len(entries) != 1 || len(entries[0].SecretIDs) != 1 || entries[0].SecretIDs[0] != plain || !*entries[0].ReferencesExpanded {
			t.Fatalf("unexpected entries: %+v", entries)
		}
	})
	t.Run("referenced secret ids are credited as unexpanded", func(t *testing.T) {
		e := newEnv(t)
		e.svc.RecordBulkRead(t.Context(), reader, service.BulkRead{
			Environment: "dev", SecretPath: "/", ExpandSecretReferences: true, IncludesPersonalOverrides: true, IncludeImports: true,
			Secrets: []service.ReturnedSecret{{ID: plain}}, ReferencedSecretIDs: []string{source},
		})
		entries := e.entries(t)
		if len(entries) != 1 || len(entries[0].SecretIDs) != 2 || *entries[0].ReferencesExpanded {
			t.Fatalf("unexpected entries: %+v", entries)
		}
	})
	t.Run("a 304 records nothing", func(t *testing.T) {
		e := newEnv(t)
		e.svc.RecordBulkRead(t.Context(), reader, service.BulkRead{Environment: "dev", SecretPath: "/", IsFiltered: true, NotModified: true, Secrets: []service.ReturnedSecret{{ID: plain}}})
		if got := e.entries(t); len(got) != 0 {
			t.Fatalf("expected nothing recorded, got %+v", got)
		}
	})
}

func TestConsumeReadStream_ResolvesFoldersAndReplicas(t *testing.T) {
	e := newEnv(t)
	ctx := t.Context()
	e.svc.RecordBulkRead(ctx, reader, service.BulkRead{Environment: "dev", SecretPath: "/", Recursive: true, IncludeImports: true, ExpandSecretReferences: true})
	e.svc.RecordRead(ctx, reader, []string{copyID, plain}, false)
	if err := e.svc.ConsumeReadStream(ctx); err != nil {
		t.Fatal(err)
	}
	if got := e.entries(t); len(got) != 0 {
		t.Fatalf("flushed entries must be trimmed, %d left", len(got))
	}
	reads, err := e.store.FindLastReads(ctx, []string{tree[0].ID, tree[1].ID, tree[2].ID, copyID, source, plain}, models.WindowStart(e.now))
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, r := range reads {
		got = append(got, r.ObjectID+"/"+string(r.ObjectType))
	}
	sort.Strings(got)
	want := []string{
		tree[0].ID + "/folder", tree[1].ID + "/folder",
		source + "/secret-unexpanded", plain + "/secret-unexpanded",
	}
	sort.Strings(want)
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range got {
		if got[i] != want[i] {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
}

func TestConsumeReadStream_SkipsWhenLockHeldAndLeavesStream(t *testing.T) {
	e := newEnv(t)
	ctx := t.Context()
	e.svc.RecordRead(ctx, reader, []string{plain}, true)
	lock, err := e.keys.AcquireLock(ctx, []string{keystore.PrefixSecretReadActivityConsumerLock}, time.Minute, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = lock.Release(ctx) }()
	if err := e.svc.ConsumeReadStream(ctx); err != nil {
		t.Fatal(err)
	}
	if got := len(e.entries(t)); got != 1 {
		t.Fatalf("stream must be untouched, got %d entries", got)
	}
	if reads, _ := e.store.FindLastReads(ctx, []string{plain}, models.WindowStart(e.now)); len(reads) != 0 {
		t.Fatalf("nothing must be stored, got %+v", reads)
	}
}

func TestConsumeReadStream_DropsReadsOlderThanTheWindow(t *testing.T) {
	e := newEnv(t)
	ctx := t.Context()
	e.now = e.now.Add(-40 * 24 * time.Hour)
	e.svc.RecordRead(ctx, reader, []string{plain}, true)
	e.now = time.Now().UTC()
	if err := e.svc.ConsumeReadStream(ctx); err != nil {
		t.Fatal(err)
	}
	if got := len(e.entries(t)); got != 0 {
		t.Fatalf("stale entries are still trimmed, %d left", got)
	}
	if reads, _ := e.store.FindLastReads(ctx, []string{plain}, time.Time{}); len(reads) != 0 {
		t.Fatalf("stale reads must not be stored, got %+v", reads)
	}
}

func TestMaintainPartitions(t *testing.T) {
	e := newEnv(t)
	ctx := t.Context()
	if err := e.svc.MaintainPartitions(ctx); err != nil {
		t.Fatal(err)
	}
	created, _ := e.store.CreateMonthlyPartitions(ctx, models.MonthStart(e.now, 0), 4)
	if created != 0 {
		t.Fatalf("the job must keep four months of partitions, %d were missing", created)
	}
}
