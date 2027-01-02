// Package pgtest gives store tests a real Postgres with the Infisical schema.
package pgtest

import (
	"context"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/wait"

	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/schema"
)

var (
	once    sync.Once
	baseURI string
	baseErr error
)

// New returns a pg.DB connected to a schema-loaded database shared by the test
// binary. Tests must create their own rows (use unique IDs) and not assume empty tables.
//
// It uses TEST_DB_CONNECTION_URI when set (see docker-compose.test.yml), and
// otherwise starts a Postgres container.
func New(t *testing.T) pg.DB {
	t.Helper()
	once.Do(func() { baseURI, baseErr = start() })
	if baseErr != nil {
		t.Fatalf("pgtest: %v", baseErr)
	}
	db, err := pg.NewPostgresDB(t.Context(), baseURI, "", nil)
	if err != nil {
		t.Fatalf("pgtest: connecting: %v", err)
	}
	t.Cleanup(db.Close)
	return db
}

func start() (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()

	uri := os.Getenv("TEST_DB_CONNECTION_URI")
	if uri == "" {
		container, err := testcontainers.GenericContainer(ctx, testcontainers.GenericContainerRequest{
			ContainerRequest: testcontainers.ContainerRequest{
				Image:        "postgres:16-alpine",
				ExposedPorts: []string{"5432/tcp"},
				Env:          map[string]string{"POSTGRES_USER": "infisical", "POSTGRES_PASSWORD": "infisical", "POSTGRES_DB": "infisical"},
				WaitingFor: wait.ForAll(
					wait.ForListeningPort("5432/tcp"),
					wait.ForLog("database system is ready to accept connections").WithOccurrence(2),
				).WithDeadline(90 * time.Second),
			},
			Started: true,
		})
		if err != nil {
			return "", fmt.Errorf("starting postgres: %w", err)
		}
		host, err := container.Host(ctx)
		if err != nil {
			return "", err
		}
		port, err := container.MappedPort(ctx, "5432/tcp")
		if err != nil {
			return "", err
		}
		uri = fmt.Sprintf("postgres://infisical:infisical@%s:%s/infisical?sslmode=disable", host, port.Port())
	}

	conn, err := pgx.Connect(ctx, uri)
	if err != nil {
		return "", fmt.Errorf("connecting: %w", err)
	}
	defer conn.Close(ctx)
	// Serialise schema creation across test binaries sharing one database.
	if _, err := conn.Exec(ctx, `SELECT pg_advisory_lock(7233001)`); err != nil {
		return "", err
	}
	if err := schema.Apply(ctx, conn); err != nil {
		return "", err
	}
	return uri, nil
}

// NewOrg inserts an organization and returns its ID.
func NewOrg(t *testing.T, db pg.DB) string {
	t.Helper()
	var id string
	slug := "org-" + unique()
	if err := db.Primary().QueryRow(t.Context(),
		`INSERT INTO organizations (name, slug) VALUES ($1, $1) RETURNING id::text`, slug).Scan(&id); err != nil {
		t.Fatalf("pgtest.NewOrg: %v", err)
	}
	return id
}

// NewProject inserts a secret-manager project in a new organization and returns its ID.
func NewProject(t *testing.T, db pg.DB) string {
	t.Helper()
	var id string
	slug := "project-" + unique()
	if err := db.Primary().QueryRow(t.Context(),
		`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'secret-manager') RETURNING id`,
		slug, NewOrg(t, db)).Scan(&id); err != nil {
		t.Fatalf("pgtest.NewProject: %v", err)
	}
	return id
}

func unique() string { return fmt.Sprintf("%d", time.Now().UnixNano()) }
