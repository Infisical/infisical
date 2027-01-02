// Package service holds the dashboard use cases that read secrets.
// Spec: backend/src/server/routes/v1/dashboard-router.ts.
package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsdashboard/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
)

// SecretQuery names one secret of a folder.
type SecretQuery struct {
	ProjectID   string
	Environment string
	SecretPath  string
	SecretKey   string
	// Personal reads the actor's personal override instead of the shared secret.
	Personal bool
}

// Secret is a secret with its decrypted value.
type Secret struct {
	ID    string
	Value string
}

// Secrets reads a secret by name, searching the folder's imports, under the actor's permissions.
type Secrets interface {
	SecretValue(ctx context.Context, actor *auth.Identity, q SecretQuery) (*Secret, error)
}

// ReadRecorder records which secrets an actor read.
type ReadRecorder interface {
	RecordRead(ctx context.Context, actor *auth.Identity, projectID string, secretIDs []string)
}

// Auditor records audit log events; it never fails the request.
type Auditor interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

// KeyQuery names a secret key to look for across environments of one folder path.
type KeyQuery struct {
	ProjectID    string
	Environments []string
	SecretPath   string
	SecretKey    string
}

// KeyEnvironments lists the environments whose folder at a path holds a shared secret with a key
// the actor can describe.
type KeyEnvironments interface {
	SharedKeyEnvironments(ctx context.Context, actor *auth.Identity, q KeyQuery) ([]string, error)
}

type Deps struct {
	Secrets Secrets
	Keys    KeyEnvironments
	Reads   ReadRecorder
	Audit   Auditor
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

// SecretValue reveals one secret's value. Reading a personal override is neither recorded nor audited.
func (s *Service) SecretValue(ctx context.Context, actor *auth.Identity, q SecretQuery) (*Secret, error) {
	secret, err := s.deps.Secrets.SecretValue(ctx, actor, q)
	if err != nil || q.Personal {
		return secret, err
	}
	s.deps.Reads.RecordRead(ctx, actor, q.ProjectID, []string{secret.ID})
	s.deps.Audit.Record(ctx, actor, &audit.RecordInput{ProjectID: q.ProjectID, Event: audit.Event{
		Type: audit.EventTypeDashboardGetSecretValue,
		Metadata: map[string]any{
			"environment": q.Environment, "secretPath": q.SecretPath, "secretKey": q.SecretKey, "secretId": secret.ID,
		},
	}})
	return secret, nil
}

// SecretKeyEnvironments answers which of the requested environments already hold the key, in
// request order, so the dashboard can warn before a create collides.
func (s *Service) SecretKeyEnvironments(ctx context.Context, actor *auth.Identity, q KeyQuery) ([]string, error) {
	q.SecretPath = models.CanonicalSecretPath(q.SecretPath)
	found, err := s.deps.Keys.SharedKeyEnvironments(ctx, actor, q)
	if err != nil {
		return nil, err
	}
	existing := make(map[string]bool, len(found))
	for _, env := range found {
		existing[env] = true
	}
	result := []string{}
	for _, env := range q.Environments {
		if existing[env] {
			result = append(result, env)
		}
	}
	return result, nil
}
