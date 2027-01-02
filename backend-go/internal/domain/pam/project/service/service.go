// Package service resolves an org's PAM project, creating it on first use seeded with the org's current admins
// (PAM has no org-admin fallback, so without them nobody could manage it).
// Spec: backend/src/ee/services/pam-project/pam-project-resolver.ts.
package service

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/project/models"
	"github.com/infisical/api/internal/domain/pam/project/store"
	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Stores struct {
	Bootstrap store.Store
}

// Projects creates the project row in the bootstrap's transaction.
type Projects interface {
	InsertProject(ctx context.Context, tx *pgtx.Tx, in projectmodels.NewInput) (*projectmodels.Project, error)
}

type Cache interface {
	LookupItem(ctx context.Context, key string) (string, bool, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
}

// Meter is told when the bootstrap's seeded admins changed the org's PAM identity count.
type Meter interface {
	PamIdentitiesChanged(ctx context.Context, orgID uuid.UUID)
}

type Deps struct {
	Tx       pgtx.Runner[Stores]
	Projects Projects
	Cache    Cache
	Meter    Meter
	Logger   *slog.Logger
}

type Service struct {
	deps *Deps
}

func New(deps *Deps) *Service {
	if deps.Logger == nil {
		deps.Logger = slog.Default()
	}
	return &Service{deps: deps}
}

// FindDefaultProjectID never bootstraps, for checks that must not create PAM as a side effect. "" when absent.
func (s *Service) FindDefaultProjectID(ctx context.Context, orgID uuid.UUID) (string, error) {
	var id string
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		var err error
		id, err = st.Bootstrap.FindNewestLiveID(ctx, orgID)
		return err
	})
	return id, err
}

// Resolve returns the org's PAM project, creating it on first use. The ID is cached per org as a JSON string,
// the encoding the TS withCache helper reads and writes under the same key.
func (s *Service) Resolve(ctx context.Context, orgID uuid.UUID) (string, error) {
	key := keystore.PrefixPamDefaultProject(orgID.String())
	if raw, ok, err := s.deps.Cache.LookupItem(ctx, key); err == nil && ok {
		var cached string
		if err := json.Unmarshal([]byte(raw), &cached); err == nil && cached != "" {
			return cached, nil
		}
		s.deps.Logger.WarnContext(ctx, "Ignoring an unreadable cached PAM project", slog.String("key", key))
	}
	id, err := s.resolve(ctx, orgID)
	if err != nil {
		return "", err
	}
	encoded, err := json.Marshal(id)
	if err != nil {
		return "", fmt.Errorf("pamproject.Resolve: encode project id: %w", err)
	}
	if err := s.deps.Cache.SetItemWithExpiry(ctx, key, keystore.TTLPamDefaultProject, string(encoded)); err != nil {
		s.deps.Logger.WarnContext(ctx, "Failed to cache the PAM project", slog.Any("error", err))
	}
	return id, nil
}

func (s *Service) resolve(ctx context.Context, orgID uuid.UUID) (string, error) {
	var projectID string
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.Bootstrap.LockBootstrap(ctx, orgID); err != nil {
			return err
		}
		existing, err := st.Bootstrap.FindNewestLiveID(ctx, orgID)
		if err != nil || existing != "" {
			projectID = existing
			return err
		}
		admins, err := st.Bootstrap.ListOrgAdmins(ctx, orgID)
		if err != nil {
			return err
		}
		project, err := s.deps.Projects.InsertProject(ctx, tx, projectmodels.NewInput{
			OrgID: orgID, Name: models.ProjectName, Type: projectmodels.TypePAM,
			Slug: accesscontrol.Slugify("pam-" + nanoid.AlphaNumeric(4)),
		})
		if err != nil {
			return err
		}
		projectID = project.ID()
		if err := st.Bootstrap.AddAdmins(ctx, orgID, projectID, admins); err != nil {
			return err
		}
		if err := st.Bootstrap.InsertTemplates(ctx, projectID, models.DefaultTemplates()); err != nil {
			return err
		}
		tx.AfterCommit(func(ctx context.Context) { s.deps.Meter.PamIdentitiesChanged(ctx, orgID) })
		return nil
	})
	return projectID, err
}
