// Package service holds the certificate installation use cases: list, get, rename, set or clear a keystore
// password, and delete. Each is authorized by the Certificate Manager project's pki-certificate-installations rules.
package service

import (
	"context"
	"encoding/json"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/models"
	"github.com/infisical/api/internal/domain/certificates/pkiinstallation/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type Action string

const (
	ActionRead    Action = "read"
	ActionEdit    Action = "edit"
	ActionDelete  Action = "delete"
	ActionRunScan Action = "run-scan"
)

const (
	SubjectInstallations = "pki-certificate-installations"
	SubjectDiscovery     = "pki-discovery"
)

// ProjectPermission is one actor's rules on one Certificate Manager project.
type ProjectPermission interface {
	Assert(action Action, subject string) error
}

type Permission interface {
	Project(ctx context.Context, actor *auth.Identity, projectID string) (ProjectPermission, error)
}

// Cipher encrypts with the project's secret-manager data key.
type Cipher interface {
	Encrypt(ctx context.Context, projectID string, plaintext []byte) ([]byte, error)
}

type Connection struct {
	ID    uuid.UUID
	Name  string
	OrgID uuid.UUID
}

type Connections interface {
	// FindByID returns nil when no connection has the id.
	FindByID(ctx context.Context, id string) (*Connection, error)
}

// Rescans reads one installation's file again, with its new password.
type Rescans interface {
	Queue(ctx context.Context, installationID uuid.UUID) error
}

type Deps struct {
	Store       store.Store
	Permission  Permission
	Cipher      Cipher
	Connections Connections
	Rescans     Rescans
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

func errNotFound(id uuid.UUID) error {
	return errutil.NotFound("Installation with ID '%s' not found", id)
}

type ListInput struct {
	ProjectID     string
	DiscoveryID   *uuid.UUID
	CertificateID *uuid.UUID
	Search        string
	Offset        int
	Limit         int
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) ([]*models.Listed, int, error) {
	perm, err := s.deps.Permission.Project(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, 0, err
	}
	if err := perm.Assert(ActionRead, SubjectInstallations); err != nil {
		return nil, 0, err
	}
	filter := store.ListFilter{ProjectID: in.ProjectID, DiscoveryID: in.DiscoveryID, CertificateID: in.CertificateID, Search: in.Search}
	installations, err := s.deps.Store.List(ctx, filter, in.Offset, in.Limit)
	if err != nil {
		return nil, 0, err
	}
	total, err := s.deps.Store.Count(ctx, filter)
	if err != nil {
		return nil, 0, err
	}
	return installations, total, nil
}

// Get returns the installation with the connection that found it, nil when that connection is gone or belongs
// to another organization.
func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Detail, *Connection, error) {
	detail, err := s.deps.Store.FindDetail(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	if detail == nil {
		return nil, nil, errNotFound(id)
	}
	perm, err := s.deps.Permission.Project(ctx, actor, detail.ProjectID)
	if err != nil {
		return nil, nil, err
	}
	if err := perm.Assert(ActionRead, SubjectInstallations); err != nil {
		return nil, nil, err
	}
	connectionID := detail.ConnectionID()
	if connectionID == "" {
		return detail, nil, nil
	}
	connection, err := s.deps.Connections.FindByID(ctx, connectionID)
	if err != nil {
		return nil, nil, err
	}
	if connection == nil || connection.OrgID != actor.OrgID {
		return detail, nil, nil
	}
	return detail, connection, nil
}

// PasswordChange is the keystore password an update asks for: none, a new one, or cleared (Set with nil Value).
type PasswordChange struct {
	Set   bool
	Value *string
}

func (p PasswordChange) setting() bool { return p.Set && p.Value != nil }

type UpdateInput struct {
	ID       uuid.UUID
	Name     *string
	Password PasswordChange
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*models.Installation, error) {
	installation, err := s.deps.Store.FindByID(ctx, in.ID)
	if err != nil {
		return nil, err
	}
	if installation == nil {
		return nil, errNotFound(in.ID)
	}
	perm, err := s.deps.Permission.Project(ctx, actor, installation.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := perm.Assert(ActionEdit, SubjectInstallations); err != nil {
		return nil, err
	}
	if in.Password.setting() {
		if err := perm.Assert(ActionRunScan, SubjectDiscovery); err != nil {
			return nil, err
		}
	}
	if in.Password.Set {
		if err := installation.CheckPasswordChange(in.Password.setting()); err != nil {
			return nil, err
		}
	}

	update := store.Update{Name: in.Name, SetCredentials: in.Password.Set}
	if in.Password.setting() {
		plaintext, err := json.Marshal(map[string]string{"keystorePassword": *in.Password.Value})
		if err != nil {
			return nil, err
		}
		if update.Credentials, err = s.deps.Cipher.Encrypt(ctx, installation.ProjectID, plaintext); err != nil {
			return nil, err
		}
	}
	updated, err := s.deps.Store.Update(ctx, in.ID, update)
	if err != nil {
		return nil, err
	}
	if in.Password.setting() {
		if err := s.deps.Rescans.Queue(ctx, in.ID); err != nil {
			return nil, err
		}
	}
	return updated, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Installation, error) {
	installation, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if installation == nil {
		return nil, errNotFound(id)
	}
	perm, err := s.deps.Permission.Project(ctx, actor, installation.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := perm.Assert(ActionDelete, SubjectInstallations); err != nil {
		return nil, err
	}
	if err := s.deps.Store.Delete(ctx, id); err != nil {
		return nil, err
	}
	return installation, nil
}
