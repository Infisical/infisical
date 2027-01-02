//go:build integration

package store_test

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/insights/store"
	insightstest "github.com/infisical/api/internal/domain/secretsmanager/insights/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct{ db pg.DB }

func (s seeder) exec(t insightstest.TB, sql string, args ...any) {
	t.Helper()
	if _, err := s.db.Primary().Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func (s seeder) scan(t insightstest.TB, sql string, args ...any) string {
	t.Helper()
	var id string
	if err := s.db.Primary().QueryRow(context.Background(), sql, args...).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func (s seeder) NewProject(t insightstest.TB, orgID string, blindIndexEnabled bool) insightstest.Scope {
	if orgID == "" {
		orgID = s.scan(t, `INSERT INTO organizations (name, slug) VALUES ($1, $1) RETURNING id::text`, "org-"+uuid.NewString())
	}
	sc := insightstest.Scope{OrgID: orgID, ProjectName: "project-" + uuid.NewString()}
	sc.ProjectID = s.scan(t, `INSERT INTO projects (name, slug, "orgId", type, version, "secretBlindIndexEnabled")
		VALUES ($1, $1, $2, 'secret-manager', 3, $3) RETURNING id`, sc.ProjectName, orgID, blindIndexEnabled)
	sc.EnvID = s.scan(t, `INSERT INTO project_environments (name, slug, position, "projectId")
		VALUES ('Development', 'dev', 1, $1) RETURNING id::text`, sc.ProjectID)
	sc.RootFolderID = s.scan(t, `INSERT INTO secret_folders (name, "envId") VALUES ('root', $1) RETURNING id::text`, sc.EnvID)
	return sc
}

func (s seeder) AddFolder(t insightstest.TB, sc insightstest.Scope, parentID, name string) string {
	return s.scan(t, `INSERT INTO secret_folders (name, "envId", "parentId") VALUES ($1, $2, $3) RETURNING id::text`, name, sc.EnvID, parentID)
}

func (s seeder) AddSecret(t insightstest.TB, _ insightstest.Scope, sec insightstest.Secret) {
	if sec.UpdatedAt.IsZero() {
		sec.UpdatedAt = time.Now()
	}
	var userID *string
	if sec.Personal {
		id := s.AddUser(t, "Personal", "Owner")
		userID = &id
	}
	s.exec(t, `INSERT INTO secrets_v2 (key, "folderId", "encryptedValue", "secretValueBlindIndex", "secretValueOrgBlindIndex",
			"userId", type, "updatedAt", "createdAt")
		VALUES ($1, $2, $3, NULLIF($4, ''), NULLIF($5, ''), $6, $7, $8, $8)`,
		sec.Key, sec.FolderID, sec.EncryptedValue, sec.BlindIndex, sec.OrgBlindIndex, userID,
		map[bool]string{true: "personal", false: "shared"}[sec.Personal], sec.UpdatedAt)
}

func (s seeder) SetOrgTracking(t insightstest.TB, orgID string, enabled bool) {
	s.exec(t, `UPDATE organizations SET "orgWideSecretValueTrackingEnabled" = $2 WHERE id::text = $1`, orgID, enabled)
}

func (s seeder) AddUser(t insightstest.TB, firstName, lastName string) string {
	return s.scan(t, `INSERT INTO users (username, "firstName", "lastName") VALUES ($1, $2, $3) RETURNING id::text`,
		"user-"+uuid.NewString(), firstName, lastName)
}

func (s seeder) AddEvent(t insightstest.TB, sc insightstest.Scope, e insightstest.Event) {
	meta, err := json.Marshal(e.Metadata)
	if err != nil {
		t.Fatal(err)
	}
	s.exec(t, `INSERT INTO audit_logs (actor, "actorMetadata", "eventType", "orgId", "projectId", "createdAt", "updatedAt")
		VALUES ($1, $2, $3, $4, $5, $6, $6)`, e.Actor, meta, e.Type, sc.OrgID, sc.ProjectID, e.CreatedAt)
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	insightstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{db})
}

func TestPostgresStore_ProjectWarningsRankEveryProject(t *testing.T) {
	db := pgtest.New(t)
	seed := seeder{db}
	s := store.NewPostgres(pgtx.PoolConn(db))
	ctx := t.Context()

	clean := seed.NewProject(t, "", true)
	noisy := seed.NewProject(t, clean.OrgID, true)
	untracked := seed.NewProject(t, clean.OrgID, false)
	old := time.Now().AddDate(0, 0, -200)
	for i, sc := range []insightstest.Scope{noisy, noisy, untracked, untracked} {
		seed.AddSecret(t, sc, insightstest.Secret{FolderID: sc.RootFolderID, Key: fmt.Sprintf("K%d", i), BlindIndex: "same", UpdatedAt: old})
	}

	got, err := s.FindProjectWarnings(ctx, clean.OrgID, time.Now().AddDate(0, 0, -90), 0, 10, false)
	if err != nil {
		t.Fatal(err)
	}
	if got.TotalProjects != 3 || got.ProjectsWithIssues != 1 || len(got.Projects) != 3 {
		t.Fatalf("FindProjectWarnings = %+v", got)
	}
	top := got.Projects[0]
	if top.ProjectID != noisy.ProjectID || top.SeverityScore != 2 || top.DuplicatedSecrets == nil || *top.DuplicatedSecrets != 2 || top.StaleSecrets != 2 {
		t.Fatalf("top = %+v", top)
	}
	for _, p := range got.Projects[1:] {
		if p.ProjectID == untracked.ProjectID && (p.DuplicatedSecrets != nil || p.SeverityScore != 0) {
			t.Fatalf("untracked = %+v, want duplicates hidden and no score", p)
		}
	}
	if issues, err := s.FindProjectWarnings(ctx, clean.OrgID, time.Now().AddDate(0, 0, -90), 0, 10, true); err != nil || len(issues.Projects) != 1 || issues.Projects[0].ProjectID != noisy.ProjectID {
		t.Fatalf("onlyWithIssues = %+v, %v", issues, err)
	}
	if page, err := s.FindProjectWarnings(ctx, clean.OrgID, time.Now(), 5, 10, false); err != nil || len(page.Projects) != 0 {
		t.Fatalf("past the end = %+v, %v", page, err)
	}
}

func TestPostgresStore_SecretCreationsByUTCWeek(t *testing.T) {
	db := pgtest.New(t)
	seed := seeder{db}
	s := store.NewPostgres(pgtx.PoolConn(db))
	sc := seed.NewProject(t, "", true)
	monday := time.Date(2026, 3, 2, 10, 0, 0, 0, time.UTC)
	for i, at := range []time.Time{monday, monday.Add(48 * time.Hour), monday.AddDate(0, 0, 7)} {
		seed.AddSecret(t, sc, insightstest.Secret{FolderID: sc.RootFolderID, Key: fmt.Sprintf("K%d", i), UpdatedAt: at})
	}
	seed.AddSecret(t, sc, insightstest.Secret{FolderID: sc.RootFolderID, Key: "MINE", UpdatedAt: monday, Personal: true})

	weeks, err := s.FindSecretCreationsByWeek(t.Context(), sc.OrgID, monday.AddDate(0, 0, -7), monday.AddDate(0, 0, 7))
	if err != nil || len(weeks) != 1 || weeks[0].WeekStart != "2026-03-02" || weeks[0].Count != 2 {
		t.Fatalf("FindSecretCreationsByWeek = %+v, %v", weeks, err)
	}
	if n, err := s.CountSecretCreations(t.Context(), sc.OrgID, monday.AddDate(0, 0, 7)); err != nil || n != 1 {
		t.Fatalf("CountSecretCreations = %d, %v", n, err)
	}
}
