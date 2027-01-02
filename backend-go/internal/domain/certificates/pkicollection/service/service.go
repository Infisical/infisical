// Package service implements PKI collections: create, read, edit and delete a collection, and add, list and
// remove the CAs and certificates in it. Every check follows the TS service order, which decides 403 vs 404.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkicollection/models"
	"github.com/infisical/api/internal/domain/certificates/pkicollection/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

type Permission interface {
	// Assert checks the pki-collections subject in the Certificate Manager project.
	Assert(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
}

type CertificateAuthorities interface {
	ExistsInProject(ctx context.Context, projectID string, caID uuid.UUID) (bool, error)
}

// Certificate is what adding a certificate to a collection needs to know about it.
type Certificate struct {
	DisplayName string
	DeletedAt   *time.Time
}

type Certificates interface {
	FindInProject(ctx context.Context, projectID string, certID uuid.UUID) (*Certificate, error)
}

// CertificateLocks holds a certificate row against deletion until the transaction ends.
type CertificateLocks interface {
	FindForShare(ctx context.Context, certID uuid.UUID) (*Certificate, error)
}

type Stores struct {
	Collections  store.Store
	Certificates CertificateLocks
}

type Deps struct {
	Store        store.Store
	Tx           pgtx.Runner[Stores]
	Permission   Permission
	CAs          CertificateAuthorities
	Certificates Certificates
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// parseID mirrors the TS DAL, where a malformed id fails inside Postgres.
func parseID(value string) (uuid.UUID, error) {
	id, err := uuid.Parse(value)
	if err != nil {
		return uuid.Nil, errutil.DatabaseErr("Failed to find PKI collection").WithErrf("pkicollection: invalid uuid %q: %w", value, err)
	}
	return id, nil
}

func (s *Service) load(ctx context.Context, collectionID string) (*models.Collection, error) {
	id, err := parseID(collectionID)
	if err != nil {
		return nil, err
	}
	c, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if c == nil {
		return nil, errutil.NotFound("PKI collection with ID '%s' not found", collectionID)
	}
	return c, nil
}

func (s *Service) loadPermitted(ctx context.Context, actor *auth.Identity, collectionID string, action Action) (*models.Collection, error) {
	c, err := s.load(ctx, collectionID)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.Assert(ctx, actor, c.ProjectID(), action); err != nil {
		return nil, err
	}
	return c, nil
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, projectID, name, description string) (*models.Collection, error) {
	if err := s.deps.Permission.Assert(ctx, actor, projectID, ActionCreate); err != nil {
		return nil, err
	}
	c, err := models.NewCollection(projectID, name, description)
	if err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	return s.deps.Store.Create(ctx, c)
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, collectionID string) (*models.Collection, error) {
	return s.loadPermitted(ctx, actor, collectionID, ActionRead)
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, collectionID string, name, description *string) (*models.Collection, error) {
	c, err := s.loadPermitted(ctx, actor, collectionID, ActionEdit)
	if err != nil {
		return nil, err
	}
	c.Edit(name, description)
	updated, err := s.deps.Store.Update(ctx, c)
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, errutil.NotFound("PKI collection with ID '%s' not found", collectionID)
	}
	return updated, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, collectionID string) (*models.Collection, error) {
	c, err := s.loadPermitted(ctx, actor, collectionID, ActionDelete)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Store.Delete(ctx, c.ID()); err != nil {
		return nil, err
	}
	return c, nil
}

type ItemPage struct {
	Collection *models.Collection
	Items      []models.ListedItem
	TotalCount int
}

// ListItems counts every item of the collection, whatever the type filter, as the TS service does.
func (s *Service) ListItems(ctx context.Context, actor *auth.Identity, collectionID string, f store.ItemFilter) (*ItemPage, error) {
	c, err := s.loadPermitted(ctx, actor, collectionID, ActionRead)
	if err != nil {
		return nil, err
	}
	items, err := s.deps.Store.ListItems(ctx, c.ID(), f)
	if err != nil {
		return nil, err
	}
	total, err := s.deps.Store.CountItems(ctx, c.ID())
	if err != nil {
		return nil, err
	}
	return &ItemPage{Collection: c, Items: items, TotalCount: total}, nil
}

func deletedErr(cert *Certificate) error {
	return errutil.BadRequest("Certificate '%s' was deleted on %s. It can't be added to a collection.",
		cert.DisplayName, cert.DeletedAt.UTC().Format("2006-01-02T15:04:05.000Z"))
}

func (s *Service) AddItem(ctx context.Context, actor *auth.Identity, collectionID string, itemType models.ItemType, itemID string) (*models.Collection, *models.Item, error) {
	c, err := s.loadPermitted(ctx, actor, collectionID, ActionCreate)
	if err != nil {
		return nil, nil, err
	}
	switch itemType {
	case models.ItemTypeCA:
		item, err := s.addCA(ctx, c, itemID)
		return c, item, err
	case models.ItemTypeCertificate:
		item, err := s.addCertificate(ctx, c, itemID)
		return c, item, err
	}
	return nil, nil, errutil.BadRequest("Invalid PKI item type")
}

func (s *Service) addCA(ctx context.Context, c *models.Collection, itemID string) (*models.Item, error) {
	caID, err := parseID(itemID)
	if err != nil {
		return nil, err
	}
	existing, err := s.deps.Store.FindItemFor(ctx, c.ID(), models.ItemTypeCA, caID)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, errutil.BadRequest("CA is already part of the PKI collection")
	}
	found, err := s.deps.CAs.ExistsInProject(ctx, c.ProjectID(), caID)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errutil.NotFound("CA with ID '%s' not found", itemID)
	}
	item, err := models.NewItem(c.ID(), models.ItemTypeCA, caID)
	if err != nil {
		return nil, err
	}
	return s.deps.Store.CreateItem(ctx, item)
}

func (s *Service) addCertificate(ctx context.Context, c *models.Collection, itemID string) (*models.Item, error) {
	certID, err := parseID(itemID)
	if err != nil {
		return nil, err
	}
	existing, err := s.deps.Store.FindItemFor(ctx, c.ID(), models.ItemTypeCertificate, certID)
	if err != nil {
		return nil, err
	}
	if existing != nil {
		return nil, errutil.BadRequest("Certificate already part of the PKI collection")
	}
	cert, err := s.deps.Certificates.FindInProject(ctx, c.ProjectID(), certID)
	if err != nil {
		return nil, err
	}
	if cert == nil {
		return nil, errutil.NotFound("Certificate with ID '%s' not found", itemID)
	}
	if cert.DeletedAt != nil {
		return nil, deletedErr(cert)
	}
	item, err := models.NewItem(c.ID(), models.ItemTypeCertificate, certID)
	if err != nil {
		return nil, err
	}
	var created *models.Item
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		locked, err := st.Certificates.FindForShare(ctx, certID)
		if err != nil {
			return err
		}
		if locked == nil {
			return errutil.NotFound("Certificate with ID '%s' not found", itemID)
		}
		if locked.DeletedAt != nil {
			return deletedErr(locked)
		}
		created, err = st.Collections.CreateItem(ctx, item)
		return err
	})
	if err != nil {
		return nil, err
	}
	return created, nil
}

func (s *Service) RemoveItem(ctx context.Context, actor *auth.Identity, collectionID, itemID string) (*models.Collection, *models.Item, error) {
	c, err := s.load(ctx, collectionID)
	if err != nil {
		return nil, nil, err
	}
	id, err := parseID(itemID)
	if err != nil {
		return nil, nil, err
	}
	item, err := s.deps.Store.FindItem(ctx, c.ID(), id)
	if err != nil {
		return nil, nil, err
	}
	if item == nil {
		return nil, nil, errutil.NotFound("PKI collection item with ID '%s' not found", itemID)
	}
	if err := s.deps.Permission.Assert(ctx, actor, c.ProjectID(), ActionDelete); err != nil {
		return nil, nil, err
	}
	if err := s.deps.Store.DeleteItem(ctx, item.ID()); err != nil {
		return nil, nil, err
	}
	return c, item, nil
}
