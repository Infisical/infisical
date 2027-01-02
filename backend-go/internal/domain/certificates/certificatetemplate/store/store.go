package store

import (
	"context"

	"github.com/infisical/api/internal/domain/certificates/certificatetemplate/models"
)

// Store reads templates with their CA's project. FindByName and List name the CA by its name;
// FindByID only finds templates of internal CAs and names the CA by its friendly name, as the
// v1 routes did.
type Store interface {
	FindByID(ctx context.Context, id string) (*models.Template, error)
	FindByName(ctx context.Context, projectID, name string) (*models.Template, error)
	List(ctx context.Context, projectID string, limit, offset int) ([]models.Template, int, error)
	Create(ctx context.Context, t *models.Template) (*models.Template, error)
	Update(ctx context.Context, t *models.Template) (*models.Template, error)
	Delete(ctx context.Context, id string) (*models.Template, error)
}
