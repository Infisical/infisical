// Package service copies a Certificate Manager project's internal CAs, policies and profiles into the
// organization's active Certificate Manager instance. It owns no tables: every row it writes belongs to the
// CA, policy and profile capabilities.
package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Project is what the export needs to know about a project.
type Project struct {
	OrgID         uuid.UUID
	IsCertManager bool
}

type Orgs interface {
	IsOrgAdmin(ctx context.Context, actor *auth.Identity) (bool, error)
	// ActiveCertManagerProjectID returns the org's defaultCertManagerProjectId; found is false when the org is missing.
	ActiveCertManagerProjectID(ctx context.Context, orgID uuid.UUID) (projectID *string, found bool, err error)
}

type Projects interface {
	FindProject(ctx context.Context, projectID string) (*Project, error)
}

type Deps struct {
	Orgs     Orgs
	Projects Projects
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

type Rename struct{ Original, New string }

type Result struct {
	SourceProjectID, DestinationProjectID string
	ExportedCertificateAuthorities        int
	RenamedCertificateAuthorities         []Rename
	ExportedCertificatePolicies           int
	RenamedCertificatePolicies            []Rename
	ExportedCertificateProfiles           int
	SkippedCertificateProfiles            int
	RenamedCertificateProfiles            []Rename
}

// Export checks the same preconditions as the TS service, in the same order. Copying the CAs needs the
// internal CA tables and key re-encryption of the ca-internal unit.
func (s *Service) Export(ctx context.Context, actor *auth.Identity, sourceProjectID string) (*Result, error) {
	if actor.Actor != auth.ActorTypeUser && actor.Actor != auth.ActorTypeIdentity {
		return nil, errutil.BadRequest("Invalid actor for cert manager export")
	}
	admin, err := s.deps.Orgs.IsOrgAdmin(ctx, actor)
	if err != nil {
		return nil, err
	}
	if !admin {
		return nil, errutil.Forbidden("Only organization admins can export cert manager entities between projects")
	}
	destinationID, found, err := s.deps.Orgs.ActiveCertManagerProjectID(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errutil.NotFound("Organization with ID '%s' not found", actor.OrgID)
	}
	if destinationID == nil {
		return nil, errutil.BadRequest("Set an active Certificate Manager instance for the organization before exporting")
	}
	if sourceProjectID == *destinationID {
		return nil, errutil.BadRequest("Source project is already the active Certificate Manager instance")
	}
	source, err := s.deps.Projects.FindProject(ctx, sourceProjectID)
	if err != nil {
		return nil, err
	}
	if source == nil {
		return nil, errutil.NotFound("Source project with ID '%s' not found", sourceProjectID)
	}
	destination, err := s.deps.Projects.FindProject(ctx, *destinationID)
	if err != nil {
		return nil, err
	}
	if destination == nil {
		return nil, errutil.NotFound("Destination project with ID '%s' not found", *destinationID)
	}
	if source.OrgID != actor.OrgID || destination.OrgID != actor.OrgID {
		return nil, errutil.Forbidden("Both projects must belong to your organization")
	}
	if !source.IsCertManager || !destination.IsCertManager {
		return nil, errutil.BadRequest("Both source and destination must be Certificate Manager projects")
	}
	// TODO(port): ca-internal — copying internal CAs (secrets, certs, CRLs re-encrypted under the destination key).
	return nil, errutil.NotImplemented("Exporting a Certificate Manager project is not supported yet.")
}
