package service

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// DeleteRoute says which route deletes: the generic route checks access before the type and words
// a type mismatch as a 400; the legacy route checks the type first, as a 404.
type DeleteRoute int

const (
	DeleteFromLegacyRoute DeleteRoute = iota
	DeleteFromGenericRoute
)

// Delete removes an unprotected CA no certificate profile issues from, with its grants; it returns the
// CA as it was.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, caType models.Type, id uuid.UUID, route DeleteRoute) (*View, error) {
	// Primary: the delete guards against the state it reads.
	ca, err := s.deps.Store.FindByID(ctx, pgtx.Primary, id)
	if err != nil {
		return nil, err
	}
	if ca == nil {
		return nil, caNotFound(id)
	}
	if err := s.assertInActorOrg(ctx, actor, ca); err != nil {
		return nil, err
	}
	if route == DeleteFromLegacyRoute && !ca.IsInternal() {
		return nil, caTypeMismatch(id, models.TypeInternal)
	}
	if err := s.deps.Access.AssertCA(ctx, actor, ca.ProjectID(), ca.ID(), ca.Name(), ActionDelete); err != nil {
		return nil, err
	}
	if route == DeleteFromGenericRoute {
		if caType == models.TypeInternal && !ca.IsInternal() {
			return nil, errutil.BadRequest("Internal certificate authority cannot be deleted")
		}
		if ext := ca.External(); ext != nil && ext.Type != caType {
			return nil, errutil.BadRequest("External certificate authority cannot be deleted")
		}
	}
	if err := ca.AssertDeletable(); err != nil {
		return nil, err
	}
	profiles, err := s.deps.Profiles.NamesUsingCA(ctx, ca.ID())
	if err != nil {
		return nil, err
	}
	if len(profiles) > 0 {
		return nil, errutil.BadRequest("Cannot delete CA '%s' as it is currently in use by the following certificate profiles: %s. Please remove this CA from these profiles before deleting it.", ca.Name(), strings.Join(profiles, ", "))
	}
	before, err := s.view(ctx, ca, pgtx.Primary)
	if err != nil {
		return nil, err
	}

	var deleted bool
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.CAs.LockProjectDeletes(ctx, ca.ProjectID()); err != nil {
			return err
		}
		var err error
		deleted, err = st.CAs.DeleteUnprotected(ctx, ca.ID())
		switch {
		case errors.Is(err, store.ErrReferencedByProfile):
			return errutil.BadRequest("Cannot delete this CA because certificate profiles are associated with it. Delete those certificate profiles first.")
		case errors.Is(err, store.ErrReferenced):
			return errutil.BadRequest("Cannot delete this CA because it is referenced by another resource")
		case err != nil:
			return err
		case !deleted:
			return nil
		}
		return s.deps.Access.DeleteGrants(ctx, tx, ca.ProjectID(), ca.ID())
	})
	if err != nil {
		return nil, err
	}
	if !deleted {
		// Lost a race: report what stopped the delete.
		current, err := s.deps.Store.FindByID(ctx, pgtx.Primary, id)
		if err != nil {
			return nil, err
		}
		if current == nil {
			return nil, caNotFound(id)
		}
		return nil, current.AssertDeletable()
	}
	return before, nil
}
