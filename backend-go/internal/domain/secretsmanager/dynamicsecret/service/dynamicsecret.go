package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/providers"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is a dynamic secret permission action (ProjectPermissionDynamicSecretActions).
type Action string

const (
	ActionReadRootCredential   Action = "read-root-credential"
	ActionCreateRootCredential Action = "create-root-credential"
	ActionEditRootCredential   Action = "edit-root-credential"
	ActionDeleteRootCredential Action = "delete-root-credential"
	ActionLease                Action = "lease"
)

// Service implements the dynamic secret and lease use cases.
type Service struct {
	deps   *Deps
	logger *slog.Logger
}

// New returns the service.
func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{deps: deps, logger: logger}
}

func (s *Service) now() time.Time {
	if s.deps.Now != nil {
		return s.deps.Now()
	}
	return time.Now()
}

// Location addresses a folder by project slug, environment slug and secret path.
type Location struct {
	ProjectSlug string
	Environment string
	Path        string
}

// Result is a dynamic secret with where it lives. Inputs is nil when the caller may not read them.
type Result struct {
	DynamicSecret *models.DynamicSecret
	Inputs        providers.Inputs
	ProjectID     string
	Environment   string
	SecretPath    string
}

func (s *Service) project(ctx context.Context, actor *auth.Identity, slug string) (*Project, error) {
	p, err := s.deps.Projects.FindBySlug(ctx, actor.OrgID.String(), slug)
	if err != nil {
		return nil, err
	}
	if p == nil {
		return nil, errutil.NotFound("Project with slug '%s' not found", slug)
	}
	return p, nil
}

func (s *Service) folderInEnvironment(ctx context.Context, projectID string, loc Location) (*Folder, error) {
	folder, err := s.deps.Folders.FindByPath(ctx, projectID, loc.Environment, loc.Path)
	if err != nil {
		return nil, err
	}
	if folder == nil {
		return nil, errutil.NotFound("Folder with path '%s' in environment '%s' not found", loc.Path, loc.Environment)
	}
	return folder, nil
}

func (s *Service) byName(ctx context.Context, folder *Folder, name string, notFound *errutil.Error) (*models.DynamicSecret, error) {
	ds, err := s.deps.Store.FindByName(ctx, folder.ID, name)
	if err != nil {
		return nil, err
	}
	if ds == nil {
		return nil, notFound
	}
	return ds, nil
}

func (s *Service) nameTaken(ctx context.Context, folder *Folder, name string) error {
	existing, err := s.deps.Store.FindByName(ctx, folder.ID, name)
	if err != nil {
		return err
	}
	if existing != nil {
		return errutil.BadRequest("Provided dynamic secret already exists under the folder")
	}
	return nil
}

func (s *Service) requirePlan(ctx context.Context, orgID, message string) error {
	if !s.deps.License.HasDynamicSecrets(ctx, orgID) {
		return errutil.BadRequest("%s", message)
	}
	return nil
}

func (s *Service) decryptInputs(ctx context.Context, projectID string, ds *models.DynamicSecret) (providers.Inputs, error) {
	plain, err := s.deps.Cipher.Decrypt(ctx, projectID, ds.EncryptedInput())
	if err != nil {
		return nil, err
	}
	var inputs providers.Inputs
	if err := json.Unmarshal(plain, &inputs); err != nil {
		return nil, fmt.Errorf("decode dynamic secret %s inputs: %w", ds.ID(), err)
	}
	return inputs, nil
}

func (s *Service) encryptInputs(ctx context.Context, projectID string, inputs providers.Inputs) ([]byte, error) {
	plain, err := json.Marshal(inputs)
	if err != nil {
		return nil, fmt.Errorf("encode dynamic secret inputs: %w", err)
	}
	return s.deps.Cipher.Encrypt(ctx, projectID, plain)
}

func usesGateway(inputs providers.Inputs) (bool, error) {
	gatewayID, _ := inputs["gatewayId"].(string)
	gatewayPoolID, _ := inputs["gatewayPoolId"].(string)
	if gatewayID != "" && gatewayPoolID != "" {
		return true, errutil.BadRequest("Cannot specify both a gateway and a gateway pool")
	}
	return gatewayID != "" || gatewayPoolID != "", nil
}

// TODO(port): gateway — connecting providers through a gateway or gateway pool needs the gateway relay client.
func errGatewayNotSupported() error {
	return errutil.NotImplemented("Dynamic secrets that connect through a gateway are not supported yet")
}

// CreateInput is a new dynamic secret.
type CreateInput struct {
	Location
	Name             string
	Type             models.ProviderType
	Inputs           providers.Inputs
	DefaultTTL       string
	MaxTTL           *string
	Metadata         []models.MetadataEntry
	UsernameTemplate *string
}

// Create validates the provider inputs, checks the connection and stores the dynamic secret.
func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*Result, error) {
	project, err := s.project(ctx, actor, in.ProjectSlug)
	if err != nil {
		return nil, err
	}
	ability, err := s.deps.Permissions.ProjectAbility(ctx, actor, project.ID)
	if err != nil {
		return nil, err
	}
	if err := ability.Assert(ActionCreateRootCredential, in.Environment, in.Path, in.Metadata); err != nil {
		return nil, err
	}
	if err := s.requirePlan(ctx, actor.OrgID.String(), "Failed to create dynamic secret due to plan restriction. Upgrade plan to create dynamic secret."); err != nil {
		return nil, err
	}
	folder, err := s.folderInEnvironment(ctx, project.ID, in.Location)
	if err != nil {
		return nil, err
	}
	if err := s.nameTaken(ctx, folder, in.Name); err != nil {
		return nil, err
	}
	provider, err := s.deps.Providers.For(in.Type)
	if err != nil {
		return nil, err
	}
	maxTTL := ""
	if in.MaxTTL != nil {
		maxTTL = *in.MaxTTL
	}
	inputs, err := provider.ValidateInputs(ctx, in.Inputs, providers.ValidateMeta{ProjectID: project.ID, DefaultTTL: in.DefaultTTL, MaxTTL: maxTTL})
	if err != nil {
		return nil, err
	}
	gateway, err := usesGateway(inputs)
	if err != nil {
		return nil, err
	}
	if gateway {
		return nil, errGatewayNotSupported()
	}
	if err := provider.ValidateConnection(ctx, inputs, project.ID); err != nil {
		return nil, err
	}
	encrypted, err := s.encryptInputs(ctx, project.ID, inputs)
	if err != nil {
		return nil, err
	}
	ds := models.New(models.NewInput{
		Name: in.Name, Type: in.Type, DefaultTTL: in.DefaultTTL, MaxTTL: in.MaxTTL, FolderID: folder.ID,
		EncryptedInput: encrypted, UsernameTemplate: in.UsernameTemplate, Metadata: in.Metadata,
	})
	var created *models.DynamicSecret
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		var err error
		created, err = st.DynamicSecrets.Create(ctx, actor.OrgID, ds)
		return err
	})
	if errors.Is(err, store.ErrNameTaken) {
		return nil, errutil.BadRequest("Provided dynamic secret already exists under the folder")
	}
	if err != nil {
		return nil, err
	}
	return &Result{
		DynamicSecret: created, Inputs: in.Type.RedactInputs(inputs),
		ProjectID: project.ID, Environment: in.Environment, SecretPath: in.Path,
	}, nil
}
