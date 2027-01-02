// Package service holds the proxied service business rules.
//
// Proxied services can no longer be created (Agent Proxy is moving to Agent Vault); the ones that
// exist can be read, edited, deleted and have their use reported. A service is scoped by the
// environment and path of its folder, so every use case resolves that place before it checks a
// permission.
package service

import (
	"context"
	"log/slog"
	"strings"
	"time"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is a project permission action on the proxied-services subject.
type Action string

const (
	ActionRead        Action = "read"
	ActionEdit        Action = "edit"
	ActionDelete      Action = "delete"
	ActionProxy       Action = "proxy"
	ActionReportUsage Action = "report-usage"
)

// usageReportDebounce is how long one usage report silences the next ones for the same service.
const usageReportDebounce = 60 * time.Second

// Ability is what one actor may do in one project.
type Ability interface {
	Can(action Action, environment, secretPath string) bool
	// Assert returns the permission-denied error unless Can.
	Assert(action Action, environment, secretPath string) error
	CanLease(environment, secretPath string, dynamicSecret *DynamicSecret) bool
	// AssertLease returns the permission-denied error unless CanLease.
	AssertLease(environment, secretPath string, dynamicSecret *DynamicSecret) error
}

// Permission resolves the actor's ability in a secret-manager project.
type Permission interface {
	ProjectAbility(ctx context.Context, actor *auth.Identity, projectID string) (Ability, error)
}

// License reports what the organization's plan includes.
type License interface {
	HasFeature(ctx context.Context, orgID string, feature licensemodels.PlanFeature) bool
}

// Folders places folders in the secret tree. Both lookups return found=false for no such folder.
type Folders interface {
	FindByPath(ctx context.Context, projectID, environment, secretPath string) (folderID string, found bool, err error)
	PathOf(ctx context.Context, projectID, folderID string) (secretPath string, found bool, err error)
}

// Projects reads the slug of a project; found is false when the project does not exist.
type Projects interface {
	Slug(ctx context.Context, projectID string) (slug string, found bool, err error)
}

// SecretQuery names static secrets of one folder.
type SecretQuery struct {
	ProjectID   string
	Environment string
	SecretPath  string
	Keys        []string
}

// Secrets tells which secret values the actor can read, with references expanded as the proxy
// expands them when it brokers the value.
type Secrets interface {
	// Unreadable sorts the keys the actor cannot use: hidden lists those in the folder whose value
	// the actor may not read, missing those neither in the folder nor readable through its imports.
	Unreadable(ctx context.Context, actor *auth.Identity, q SecretQuery) (hidden, missing []string, err error)
}

// DynamicSecret is what this service needs to know about a dynamic secret.
type DynamicSecret struct {
	Name     string
	Provider string
	Metadata []Metadata
}

// Metadata is a key/value label on a dynamic secret that permission conditions can match.
type Metadata struct {
	Key   string
	Value string
}

// DynamicSecrets finds the dynamic secrets of a folder by name.
type DynamicSecrets interface {
	FindByNames(ctx context.Context, folderID string, names []string) ([]DynamicSecret, error)
}

// UsageDebounce claims a key for a while; only the first claim inside the window wins.
type UsageDebounce interface {
	SetItemWithExpiryNX(ctx context.Context, key string, expiry time.Duration, value string) (bool, error)
}

// Stores are the stores an update writes in one transaction.
type Stores struct {
	Services store.Store
}

type Deps struct {
	Store          store.Store
	Tx             pgtx.Runner[Stores]
	Permission     Permission
	License        License
	Folders        Folders
	Projects       Projects
	Secrets        Secrets
	DynamicSecrets DynamicSecrets
	UsageDebounce  UsageDebounce
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "proxied-service")), deps: deps}
}

// Credential is a stored credential as one actor sees it. CallerCanLease is set only for a
// credential backed by a dynamic secret.
type Credential struct {
	models.Credential
	CallerCanLease *bool
}

// View is a proxied service as one actor sees it.
type View struct {
	Service     *models.Service
	Credentials []Credential
	CanProxy    bool
}

// Scoped is a proxied service with the place of its folder, for the audit log.
type Scoped struct {
	Service     *models.Service
	Credentials []models.Credential
	ProjectID   string
	Environment string
	SecretPath  string
}

// Create always refuses: the route is kept so old clients get an explanation.
func (s *Service) Create(context.Context) error {
	return errutil.BadRequest("Proxied services can no longer be created. Agent Proxy is moving to Agent Vault: set up access to this service in Agent Vault instead. Existing proxied services keep working and can still be edited or deleted.")
}

func (s *Service) checkLicense(ctx context.Context, actor *auth.Identity) error {
	if !s.deps.License.HasFeature(ctx, actor.OrgID.String(), licensemodels.FeatureSecretsBrokering) {
		return errutil.BadRequest("Failed to use secrets brokering due to plan restriction. Upgrade your plan to use proxied services.")
	}
	return nil
}

// canonicalPath is the form permission conditions are written against: one leading slash, no
// trailing one.
func canonicalPath(secretPath string) string {
	if secretPath != "/" {
		secretPath = strings.TrimRight(secretPath, "/")
	}
	if !strings.HasPrefix(secretPath, "/") {
		secretPath = "/" + secretPath
	}
	return secretPath
}

// place is a loaded service with what every by-ID use case needs to authorize it.
type place struct {
	service    *models.Service
	ability    Ability
	secretPath string
}

// locate loads a service by ID, then the actor's ability in its project and the path of its
// folder. The service is looked up before any permission, so a missing one is a 404 for everyone.
func (s *Service) locate(ctx context.Context, actor *auth.Identity, serviceID string) (*place, error) {
	if err := s.checkLicense(ctx, actor); err != nil {
		return nil, err
	}
	service, err := s.deps.Store.FindByID(ctx, serviceID)
	if err != nil {
		return nil, err
	}
	if service == nil {
		return nil, errutil.NotFound(`Proxied service with ID "%s" not found`, serviceID)
	}
	ability, err := s.deps.Permission.ProjectAbility(ctx, actor, service.ProjectID())
	if err != nil {
		return nil, err
	}
	secretPath, found, err := s.deps.Folders.PathOf(ctx, service.ProjectID(), service.FolderID())
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errutil.NotFound("Could not resolve the folder for this proxied service")
	}
	return &place{service: service, ability: ability, secretPath: canonicalPath(secretPath)}, nil
}

// withLeaseAccess marks, for each credential backed by a dynamic secret, whether the actor may
// lease it. A dynamic secret that no longer exists is judged as one without metadata.
func (s *Service) withLeaseAccess(ctx context.Context, ability Ability, environment, secretPath, folderID string, credentials []models.Credential) ([]Credential, error) {
	byName := map[string]*DynamicSecret{}
	if names := models.DynamicSecretNames(credentials); len(names) > 0 {
		found, err := s.deps.DynamicSecrets.FindByNames(ctx, folderID, names)
		if err != nil {
			return nil, err
		}
		for i := range found {
			byName[found[i].Name] = &found[i]
		}
	}
	out := make([]Credential, len(credentials))
	for i, c := range credentials {
		out[i] = Credential{Credential: c}
		if c.DynamicSecretName == "" {
			continue
		}
		dynamicSecret := byName[c.DynamicSecretName]
		if dynamicSecret == nil {
			dynamicSecret = &DynamicSecret{Name: c.DynamicSecretName}
		}
		canLease := ability.CanLease(environment, secretPath, dynamicSecret)
		out[i].CallerCanLease = &canLease
	}
	return out, nil
}

type ListInput struct {
	ProjectID   string
	Environment string
	SecretPath  string
}

type ListResult struct {
	ProjectSlug string
	Services    []View
}

// List returns the services of a folder to an actor who can read or proxy through them.
func (s *Service) List(ctx context.Context, actor *auth.Identity, in ListInput) (*ListResult, error) {
	if err := s.checkLicense(ctx, actor); err != nil {
		return nil, err
	}
	secretPath := canonicalPath(in.SecretPath)
	ability, err := s.deps.Permission.ProjectAbility(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	canProxy := ability.Can(ActionProxy, in.Environment, secretPath)
	if !ability.Can(ActionRead, in.Environment, secretPath) && !canProxy {
		return nil, errutil.Forbidden("You do not have permission to access proxied services in this folder")
	}
	slug, found, err := s.deps.Projects.Slug(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errutil.NotFound(`Project with ID "%s" not found`, in.ProjectID)
	}
	result := &ListResult{ProjectSlug: slug, Services: []View{}}
	folderID, found, err := s.deps.Folders.FindByPath(ctx, in.ProjectID, in.Environment, in.SecretPath)
	if err != nil || !found {
		return result, err
	}
	services, err := s.deps.Store.ListByFolder(ctx, folderID)
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(services))
	for i, service := range services {
		ids[i] = service.ID()
	}
	stored, err := s.deps.Store.ListCredentials(ctx, ids)
	if err != nil {
		return nil, err
	}
	credentials, err := s.withLeaseAccess(ctx, ability, in.Environment, secretPath, folderID, stored)
	if err != nil {
		return nil, err
	}
	for _, service := range services {
		view := View{Service: service, CanProxy: canProxy, Credentials: []Credential{}}
		for _, c := range credentials {
			if c.ServiceID == service.ID() {
				view.Credentials = append(view.Credentials, c)
			}
		}
		result.Services = append(result.Services, view)
	}
	return result, nil
}

func (s *Service) view(ctx context.Context, ability Ability, service *models.Service, environment, secretPath string, canProxy bool) (*View, error) {
	stored, err := s.deps.Store.ListCredentials(ctx, []string{service.ID()})
	if err != nil {
		return nil, err
	}
	credentials, err := s.withLeaseAccess(ctx, ability, environment, secretPath, service.FolderID(), stored)
	if err != nil {
		return nil, err
	}
	return &View{Service: service, Credentials: credentials, CanProxy: canProxy}, nil
}

// GetByID returns a service to an actor who can read or proxy through it.
func (s *Service) GetByID(ctx context.Context, actor *auth.Identity, serviceID string) (*View, error) {
	at, err := s.locate(ctx, actor, serviceID)
	if err != nil {
		return nil, err
	}
	environment := at.service.EnvironmentSlug()
	canProxy := at.ability.Can(ActionProxy, environment, at.secretPath)
	if !at.ability.Can(ActionRead, environment, at.secretPath) && !canProxy {
		return nil, errutil.Forbidden("You do not have permission to access this proxied service")
	}
	return s.view(ctx, at.ability, at.service, environment, at.secretPath, canProxy)
}

type GetByNameInput struct {
	ProjectID   string
	Environment string
	SecretPath  string
	Name        string
}

// GetByName returns the service of that name in a folder. The permission is checked before the
// lookup, so an actor without access cannot learn which names exist.
func (s *Service) GetByName(ctx context.Context, actor *auth.Identity, in GetByNameInput) (*View, error) {
	if err := s.checkLicense(ctx, actor); err != nil {
		return nil, err
	}
	secretPath := canonicalPath(in.SecretPath)
	ability, err := s.deps.Permission.ProjectAbility(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	canProxy := ability.Can(ActionProxy, in.Environment, secretPath)
	if !ability.Can(ActionRead, in.Environment, secretPath) && !canProxy {
		return nil, errutil.Forbidden("You do not have permission to access this proxied service")
	}
	folderID, found, err := s.deps.Folders.FindByPath(ctx, in.ProjectID, in.Environment, in.SecretPath)
	if err != nil {
		return nil, err
	}
	var service *models.Service
	if found {
		if service, err = s.deps.Store.FindByName(ctx, folderID, in.Name); err != nil {
			return nil, err
		}
	}
	if service == nil {
		return nil, errutil.NotFound(`Proxied service "%s" not found`, in.Name)
	}
	return s.view(ctx, ability, service, in.Environment, secretPath, canProxy)
}

// Delete removes a service and its credentials.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, serviceID string) (*Scoped, error) {
	at, err := s.locate(ctx, actor, serviceID)
	if err != nil {
		return nil, err
	}
	environment := at.service.EnvironmentSlug()
	if err := at.ability.Assert(ActionDelete, environment, at.secretPath); err != nil {
		return nil, err
	}
	if err := s.deps.Store.Delete(ctx, serviceID); err != nil {
		return nil, err
	}
	return &Scoped{Service: at.service, ProjectID: at.service.ProjectID(), Environment: environment, SecretPath: at.secretPath}, nil
}

// ReportUsage records that the proxy brokered a request for the service. Reports inside the
// debounce window of an earlier one are dropped.
func (s *Service) ReportUsage(ctx context.Context, actor *auth.Identity, serviceID string) error {
	at, err := s.locate(ctx, actor, serviceID)
	if err != nil {
		return err
	}
	if err := at.ability.Assert(ActionReportUsage, at.service.EnvironmentSlug(), at.secretPath); err != nil {
		return err
	}
	claimed, err := s.deps.UsageDebounce.SetItemWithExpiryNX(ctx, keystore.PrefixProxiedServiceUsageDebounce(serviceID), usageReportDebounce, "1")
	if err != nil {
		return errutil.InternalServer("Failed to report proxied service usage").WithErrf("claim usage debounce: %w", err)
	}
	if !claimed {
		return nil
	}
	return s.deps.Store.StampLastUsed(ctx, serviceID)
}
