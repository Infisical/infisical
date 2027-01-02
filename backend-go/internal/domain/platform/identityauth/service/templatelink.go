package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/store"
	"github.com/infisical/api/internal/platform/errutil"
)

// assertTemplateUnchanged runs inside the write that links a config to a template. The template
// was read before the transaction; it is share-locked here so it cannot change before the link
// commits, and refused if it changed or was deleted since it was read.
func assertTemplateUnchanged(ctx context.Context, locks store.TemplateLockStore, id uuid.UUID, name string, readAt time.Time) error {
	updatedAt, err := locks.FindTemplateUpdatedAtForShare(ctx, id)
	if err != nil {
		return err
	}
	if updatedAt == nil {
		return errutil.NotFound("Auth template '%s' was deleted while this request was in progress", name)
	}
	if !updatedAt.Equal(readAt) {
		return errutil.Conflict("Auth template '%s' was modified while this request was in progress. Retry the request.", name)
	}
	return nil
}
