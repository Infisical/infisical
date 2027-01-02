// Package store defines persistence for PKI applications and their attached profiles, and its
// Postgres implementation.
package store

import (
	"context"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
)

// ErrNameTaken is returned by Create and Save when another application of the project has the name.
var ErrNameTaken = errors.New("pkiapplication: application name taken")

// ActorKind names who holds an application membership.
type ActorKind string

const (
	ActorUser     ActorKind = "user"
	ActorIdentity ActorKind = "identity"
)

// CreatorMembership is the admin membership the creator of an application gets.
type CreatorMembership struct {
	OrgID         uuid.UUID
	ProjectID     string
	ApplicationID uuid.UUID
	ActorKind     ActorKind
	ActorID       uuid.UUID
}

// Store is the persistence contract. Every implementation (Postgres, the in-memory fake) must pass
// pkiapplicationtest.RunStoreContract. Lookups return (nil, nil) when nothing matches.
type Store interface {
	Create(ctx context.Context, app *models.Application) (*models.Application, error)
	FindByID(ctx context.Context, id uuid.UUID) (*models.Application, error)
	FindByName(ctx context.Context, projectID, name string) (*models.Application, error)
	// List returns a page of the project's applications with their counts.
	List(ctx context.Context, projectID string, filter models.ListFilter) ([]models.ListItem, error)
	Count(ctx context.Context, projectID, search string, applicationIDs []uuid.UUID) (int, error)
	// CountInOrgTree counts the applications of every live Certificate Manager project in the
	// organization's tree, on the primary.
	CountInOrgTree(ctx context.Context, orgID uuid.UUID) (int, error)
	// Save writes the name and description and returns the application as stored.
	Save(ctx context.Context, app *models.Application) (*models.Application, error)
	Delete(ctx context.Context, id uuid.UUID) error
	// LockForDelete takes the project's application and certificate sync deletion locks until the
	// transaction ends, the advisory locks the TS backend takes for the same deletions.
	LockForDelete(ctx context.Context, projectID string) error
	// LockByID takes a row lock on the application until the transaction ends.
	LockByID(ctx context.Context, id uuid.UUID) error
	// FindLiveIDs returns which of ids are applications of the project.
	FindLiveIDs(ctx context.Context, projectID string, ids []string) ([]string, error)

	// ListProfiles returns the attached profiles, newest attachment first.
	ListProfiles(ctx context.Context, applicationID uuid.UUID) ([]models.Profile, error)
	// HasProfile reports whether the profile is attached to the application.
	HasProfile(ctx context.Context, applicationID, profileID uuid.UUID) (bool, error)
	AttachProfiles(ctx context.Context, applicationID uuid.UUID, profileIDs []uuid.UUID) error
	DetachProfile(ctx context.Context, applicationID, profileID uuid.UUID) error
	// FindProjectProfiles returns the certificate profiles among ids that are in the project.
	FindProjectProfiles(ctx context.Context, projectID string, ids []uuid.UUID) ([]models.CertificateProfile, error)

	// AddCreatorMembership gives the creator the admin role on the new application.
	AddCreatorMembership(ctx context.Context, m CreatorMembership) error
	// DeleteMemberships removes every membership on the application with its roles.
	DeleteMemberships(ctx context.Context, applicationID uuid.UUID) error
	// MemberApplicationIDs returns the project's applications the actor holds a membership on,
	// directly or through a group.
	MemberApplicationIDs(ctx context.Context, projectID string, kind ActorKind, actorID uuid.UUID) ([]uuid.UUID, error)

	// ApplicationSyncs returns the certificate syncs of the application with their profile filters.
	ApplicationSyncs(ctx context.Context, applicationID uuid.UUID) ([]models.CertificateSync, error)
	// ProjectSyncs returns the project's certificate syncs, of one application when applicationID is
	// set and among syncIDs when it is not nil, on the primary.
	ProjectSyncs(ctx context.Context, projectID string, applicationID *uuid.UUID, syncIDs []string) ([]models.SyncRef, error)
	// ListAlertsForUpdate returns the project's alerts of the resource type and locks them until the
	// transaction ends.
	ListAlertsForUpdate(ctx context.Context, projectID, resourceType string) ([]models.Alert, error)
}
