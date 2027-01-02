// Package handler exposes dynamic secrets and their leases over HTTP.
// Spec: backend/src/ee/routes/v1/dynamic-secret-router.ts, dynamic-secret-lease-router.ts and
// dynamic-secret-lease-routers/kubernetes-lease-router.ts, mounted at /api/v1/dynamic-secrets.
package handler

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/fn"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// Audit records a project audit log event.
type Audit interface {
	Record(ctx context.Context, actor *auth.Identity, projectID string, event auditlog.Event)
}

type Handler struct {
	svc   *service.Service
	audit Audit
}

func New(svc *service.Service, audit Audit) *Handler { return &Handler{svc: svc, audit: audit} }

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// providerUnionOrder is the member order of the TS DynamicSecretProviderSchema union, which its
// discriminator error lists; it differs from the enum order.
var providerUnionOrder = []models.ProviderType{
	models.ProviderSQLDatabase, models.ProviderClickhouse, models.ProviderCassandra, models.ProviderSapAse,
	models.ProviderAwsIam, models.ProviderRedis, models.ProviderSapHana, models.ProviderAwsElastiCache,
	models.ProviderAwsMemoryDB, models.ProviderMongoAtlas, models.ProviderElasticSearch, models.ProviderMongoDB,
	models.ProviderRabbitMQ, models.ProviderAzureEntraID, models.ProviderAzureSQLDatabase, models.ProviderLdap,
	models.ProviderSnowflake, models.ProviderTotp, models.ProviderKubernetes, models.ProviderVertica,
	models.ProviderGcpIam, models.ProviderGithub, models.ProviderCouchbase, models.ProviderMilvus,
	models.ProviderSSH, models.ProviderIbmAPIConnect, models.ProviderTailscale, models.ProviderOAuth2,
	models.ProviderKafka, models.ProviderOpenRouter, models.ProviderNeon, models.ProviderPlanetScale,
}

func providerTypeNames() []string {
	names := make([]string, len(providerUnionOrder))
	for i, t := range providerUnionOrder {
		names[i] = string(t)
	}
	return names
}

func validateName(name string) error { return validateSlug("Name", name, "name") }

// validateSlug applies the TS slugSchema rules, naming the field the way its messages do.
func validateSlug(label, value string, path ...any) error {
	switch {
	case value == "":
		return errutil.Invalid(label+" field must be at least 1 lowercase character", path...)
	case len(value) > 64:
		return errutil.Invalid(label+" field must be at most 64 lowercase characters", path...)
	case !slugPattern.MatchString(value):
		return errutil.Invalid(label+" field can only contain lowercase letters, numbers, and hyphens", path...)
	}
	return nil
}

func validateTTL(value *string, field ...any) error {
	if value == nil || *value == "" {
		return nil
	}
	issue, err := models.ValidateTTL(*value)
	if err != nil {
		return err
	}
	if issue != "" {
		return errutil.Invalid(issue, field...)
	}
	return nil
}

func location(projectSlug, environment, path string) service.Location {
	path = strings.TrimSpace(path)
	if path == "" {
		path = "/"
	}
	return service.Location{ProjectSlug: projectSlug, Environment: environment, Path: fn.RemoveTrailingSlash(path)}
}

func toMetadata(in []Metadata) []models.MetadataEntry {
	if in == nil {
		return nil
	}
	out := make([]models.MetadataEntry, len(in))
	for i, m := range in {
		out[i] = models.MetadataEntry{Key: m.Key, Value: m.Value}
	}
	return out
}

func withInputs(r *service.Result, ds DynamicSecret) DynamicSecretWithInputs {
	var inputs any
	if r.Inputs != nil {
		inputs = r.Inputs
	}
	return DynamicSecretWithInputs{DynamicSecret: ds, Inputs: inputs}
}

type (
	provider struct {
		Type   string         `json:"type"`
		Inputs map[string]any `json:"inputs"`
	}
	createReq struct {
		Body struct {
			ProjectSlug      string     `json:"projectSlug" validate:"required"`
			Provider         provider   `json:"provider"`
			DefaultTTL       *string    `json:"defaultTTL" validate:"required"`
			MaxTTL           *string    `json:"maxTTL"`
			Path             string     `json:"path"`
			EnvironmentSlug  string     `json:"environmentSlug" validate:"required"`
			Name             string     `json:"name"`
			Metadata         []Metadata `json:"metadata"`
			UsernameTemplate *string    `json:"usernameTemplate"`
		}
	}
	dynamicSecretWithInputsRes struct {
		DynamicSecret DynamicSecretWithInputs `json:"dynamicSecret"`
	}

	updateReq struct {
		Name string `path:"name"`
		Body struct {
			ProjectSlug     string `json:"projectSlug" validate:"required"`
			Path            string `json:"path"`
			EnvironmentSlug string `json:"environmentSlug" validate:"required"`
			Data            struct {
				Inputs           map[string]any  `json:"inputs"`
				DefaultTTL       *string         `json:"defaultTTL"`
				MaxTTL           json.RawMessage `json:"maxTTL"`
				NewName          *string         `json:"newName"`
				Metadata         []Metadata      `json:"metadata"`
				UsernameTemplate *string         `json:"usernameTemplate"`
			} `json:"data"`
		}
	}

	deleteReq struct {
		Name string `path:"name"`
		Body struct {
			ProjectSlug     string `json:"projectSlug" validate:"required"`
			Path            string `json:"path"`
			EnvironmentSlug string `json:"environmentSlug" validate:"required"`
			IsForced        bool   `json:"isForced"`
		}
	}
	dynamicSecretRes struct {
		DynamicSecret DynamicSecret `json:"dynamicSecret"`
	}

	getReq struct {
		Name            string `path:"name"`
		ProjectSlug     string `query:"projectSlug" validate:"required"`
		Path            string `query:"path" default:"/"`
		EnvironmentSlug string `query:"environmentSlug" validate:"required"`
	}
	listReq struct {
		ProjectSlug     string `query:"projectSlug" validate:"required"`
		Path            string `query:"path" default:"/"`
		EnvironmentSlug string `query:"environmentSlug" validate:"required"`
	}
	listRes struct {
		DynamicSecrets []DynamicSecret `json:"dynamicSecrets"`
	}
	leasesRes struct {
		Leases []Lease `json:"leases"`
	}

	sshCAReq struct {
		DynamicSecretID uuid.UUID `path:"dynamicSecretId"`
	}
	sshCAPublicKeyRes struct {
		CAPublicKey string `json:"caPublicKey"`
	}
)

// Register mounts the routes under /api/v1/dynamic-secrets.
func (h *Handler) Register(r *route.Router) {
	all := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"Dynamic Secrets"}

	route.Register(r, route.Route[createReq, dynamicSecretWithInputsRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createDynamicSecret", Tags: tags,
		RateLimit: route.WriteLimit, Auth: all,
		Validate: func(_ context.Context, req *createReq) error {
			var issues []errutil.Issue
			if *req.Body.DefaultTTL == "" {
				_, err := models.ValidateTTL("")
				return err
			}
			if !models.ProviderType(req.Body.Provider.Type).Valid() {
				issues = append(issues, errutil.InvalidDiscriminator(providerTypeNames(), "provider", "type"))
			}
			ttlChecks := []struct {
				value *string
				field string
			}{{req.Body.DefaultTTL, "defaultTTL"}, {req.Body.MaxTTL, "maxTTL"}}
			for _, c := range ttlChecks {
				if err := validateTTL(c.value, c.field); err != nil {
					var invalid *errutil.ValidationError
					if !errors.As(err, &invalid) {
						return err
					}
					issues = append(issues, invalid.Issues...)
				}
			}
			req.Body.Name = strings.TrimSpace(req.Body.Name)
			if err := validateName(req.Body.Name); err != nil {
				issues = append(issues, err.(*errutil.ValidationError).Issues...)
			}
			if len(issues) > 0 {
				return &errutil.ValidationError{Issues: issues}
			}
			return nil
		},
		Handler: h.create,
	})
	route.Register(r, route.Route[updateReq, dynamicSecretWithInputsRes]{
		Method: http.MethodPatch, Path: "/{name}", OperationID: "updateDynamicSecret", Tags: tags,
		RateLimit: route.WriteLimit, Auth: all,
		Validate: func(_ context.Context, req *updateReq) error {
			if err := validateTTL(req.Body.Data.DefaultTTL, "data", "defaultTTL"); err != nil {
				return err
			}
			maxTTL, _ := nullableString(req.Body.Data.MaxTTL)
			return validateTTL(maxTTL, "data", "maxTTL")
		},
		Handler: h.update,
	})
	route.Register(r, route.Route[deleteReq, dynamicSecretRes]{
		Method: http.MethodDelete, Path: "/{name}", OperationID: "deleteDynamicSecret", Tags: tags,
		RateLimit: route.WriteLimit, Auth: all, Handler: h.delete,
	})
	route.Register(r, route.Route[getReq, dynamicSecretWithInputsRes]{
		Method: http.MethodGet, Path: "/{name}", OperationID: "getDynamicSecret", Tags: tags,
		RateLimit: route.ReadLimit, Auth: all, Handler: h.get,
	})
	route.Register(r, route.Route[listReq, listRes]{
		Method: http.MethodGet, Path: "/", OperationID: "listDynamicSecrets", Tags: tags,
		RateLimit: route.ReadLimit, Auth: all, Handler: h.list,
	})
	route.Register(r, route.Route[getReq, leasesRes]{
		Method: http.MethodGet, Path: "/{name}/leases", OperationID: "listDynamicSecretLeases", Tags: tags,
		RateLimit: route.ReadLimit, Auth: all, Handler: h.listLeases,
	})
	route.Register(r, route.Route[sshCAReq, sshCAPublicKeyRes]{
		Method: http.MethodGet, Path: "/ssh-ca-public-key/{dynamicSecretId}", OperationID: "getSshDynamicSecretCaPublicKey",
		Tags: tags, RateLimit: route.ReadLimit, Auth: all,
		Handler: func(ctx context.Context, req *sshCAReq) (*sshCAPublicKeyRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			key, err := h.svc.SSHCAPublicKey(ctx, actor, req.DynamicSecretID)
			if err != nil {
				return nil, err
			}
			return &sshCAPublicKeyRes{CAPublicKey: key}, nil
		},
	})
	route.Register(r, route.Route[sshCAReq, sshCASetupRes]{
		Method: http.MethodGet, Path: "/ssh-ca-setup/{dynamicSecretId}", OperationID: "getSshDynamicSecretCaSetup",
		Tags: tags, RateLimit: route.ReadLimit, Auth: all,
		Handler: func(ctx context.Context, req *sshCAReq) (*sshCASetupRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			key, err := h.svc.SSHCAPublicKey(ctx, actor, req.DynamicSecretID)
			if err != nil {
				return nil, err
			}
			return &sshCASetupRes{script: sshCASetupScript(key)}, nil
		},
	})
	h.registerLeases(r)
	h.registerIbmAPIConnect(r)
	route.Register(r, route.Route[entraUsersReq, []entraUser]{
		Method: http.MethodPost, Path: "/entra-id/users", OperationID: "listDynamicSecretEntraIdUsers",
		Tags: tags, RateLimit: route.ReadLimit, Auth: all, Handler: h.entraIDUsers,
	})
}

type entraUsersReq struct {
	Body struct {
		TenantID      *string `json:"tenantId" validate:"required,min=1" doc:"The tenant ID of the Azure Entra ID"`
		ApplicationID *string `json:"applicationId" validate:"required,min=1" doc:"The application ID of the Azure Entra ID App Registration"`
		ClientSecret  *string `json:"clientSecret" validate:"required,min=1" doc:"The client secret of the Azure Entra ID App Registration"`
		ProjectSlug   string  `json:"projectSlug" doc:"The slug of the project to configure the dynamic secret in"`
	}
}

type entraUser struct {
	Name  string `json:"name"`
	ID    string `json:"id"`
	Email string `json:"email"`
}

func (h *Handler) entraIDUsers(ctx context.Context, req *entraUsersReq) (*[]entraUser, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if err := validateSlug("Project slug", req.Body.ProjectSlug, "projectSlug"); err != nil {
		return nil, err
	}
	users, err := h.svc.EntraIDUsers(ctx, actor, service.EntraIDUsersInput{
		TenantID: *req.Body.TenantID, ApplicationID: *req.Body.ApplicationID,
		ClientSecret: *req.Body.ClientSecret, ProjectSlug: req.Body.ProjectSlug,
	})
	if err != nil {
		return nil, err
	}
	out := make([]entraUser, len(users))
	for i, u := range users {
		out[i] = entraUser{Name: u.Name, ID: u.ID, Email: u.Email}
	}
	return &out, nil
}

// nullableString reads a field that may be absent (nil, false), null (nil, true) or a string.
func nullableString(raw json.RawMessage) (*string, bool) {
	if len(raw) == 0 {
		return nil, false
	}
	var v *string
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, false
	}
	return v, true
}

func (h *Handler) create(ctx context.Context, req *createReq) (*dynamicSecretWithInputsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := req.Body
	res, err := h.svc.Create(ctx, actor, service.CreateInput{
		Location: location(b.ProjectSlug, b.EnvironmentSlug, b.Path), Name: b.Name,
		Type: models.ProviderType(b.Provider.Type), Inputs: b.Provider.Inputs, DefaultTTL: *b.DefaultTTL,
		MaxTTL: b.MaxTTL, Metadata: toMetadata(b.Metadata), UsernameTemplate: b.UsernameTemplate,
	})
	if err != nil {
		return nil, err
	}
	ds := res.DynamicSecret
	h.audit.Record(ctx, actor, res.ProjectID, auditlog.Event{Type: auditlog.EventTypeCreateDynamicSecret,
		Metadata: auditlog.CreateDynamicSecretEventMetadata{
			DynamicSecretName: ds.Name(), DynamicSecretType: string(ds.Type()), DynamicSecretID: ds.ID().String(),
			DefaultTTL: ds.DefaultTTL(), MaxTTL: ds.MaxTTL(), GatewayV2ID: uuidString(ds.GatewayV2ID()),
			UsernameTemplate: ds.UsernameTemplate(), Environment: res.Environment, SecretPath: res.SecretPath,
			ProjectID: res.ProjectID,
		}})
	return &dynamicSecretWithInputsRes{DynamicSecret: withInputs(res, toDynamicSecret(res.DynamicSecret))}, nil
}

func uuidString(id *uuid.UUID) *string {
	if id == nil {
		return nil
	}
	s := id.String()
	return &s
}

func (h *Handler) update(ctx context.Context, req *updateReq) (*dynamicSecretWithInputsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := req.Body
	maxTTL, maxTTLSet := nullableString(b.Data.MaxTTL)
	res, err := h.svc.Update(ctx, actor, service.UpdateInput{
		Location: location(b.ProjectSlug, b.EnvironmentSlug, b.Path), Name: strings.ToLower(req.Name),
		NewName: b.Data.NewName, Inputs: b.Data.Inputs, DefaultTTL: b.Data.DefaultTTL,
		MaxTTL: maxTTL, ClearMaxTTL: maxTTLSet && maxTTL == nil,
		Metadata: toMetadata(b.Data.Metadata), ReplaceMetadata: b.Data.Metadata != nil,
		UsernameTemplate: b.Data.UsernameTemplate,
	})
	if err != nil {
		return nil, err
	}
	ds := res.DynamicSecret
	h.audit.Record(ctx, actor, res.ProjectID, auditlog.Event{Type: auditlog.EventTypeUpdateDynamicSecret,
		Metadata: auditlog.UpdateDynamicSecretEventMetadata{
			DynamicSecretName: ds.Name(), DynamicSecretID: ds.ID().String(), DynamicSecretType: string(ds.Type()),
			UpdatedFields: res.UpdatedFields, Environment: res.Environment, SecretPath: res.SecretPath,
			ProjectID: res.ProjectID,
		}})
	return &dynamicSecretWithInputsRes{DynamicSecret: withInputs(&res.Result, toDynamicSecret(res.DynamicSecret))}, nil
}

func (h *Handler) delete(ctx context.Context, req *deleteReq) (*dynamicSecretRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	b := req.Body
	res, err := h.svc.Delete(ctx, actor, service.DeleteInput{
		Location: location(b.ProjectSlug, b.EnvironmentSlug, b.Path), Name: strings.ToLower(req.Name),
		IsForced: b.IsForced,
	})
	if err != nil {
		return nil, err
	}
	ds := res.DynamicSecret
	h.audit.Record(ctx, actor, res.ProjectID, auditlog.Event{Type: auditlog.EventTypeDeleteDynamicSecret,
		Metadata: auditlog.DeleteDynamicSecretEventMetadata{
			DynamicSecretName: ds.Name(), DynamicSecretID: ds.ID().String(), DynamicSecretType: string(ds.Type()),
			Environment: res.Environment, SecretPath: res.SecretPath, ProjectID: res.ProjectID,
		}})
	return &dynamicSecretRes{DynamicSecret: toDynamicSecret(ds)}, nil
}

func (h *Handler) get(ctx context.Context, req *getReq) (*dynamicSecretWithInputsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	res, err := h.svc.Get(ctx, actor, service.GetInput{
		Location: location(req.ProjectSlug, req.EnvironmentSlug, req.Path), Name: req.Name,
	})
	if err != nil {
		return nil, err
	}
	ds := res.DynamicSecret
	h.audit.Record(ctx, actor, res.ProjectID, auditlog.Event{Type: auditlog.EventTypeGetDynamicSecret,
		Metadata: auditlog.GetDynamicSecretEventMetadata{
			DynamicSecretName: ds.Name(), DynamicSecretID: ds.ID().String(), DynamicSecretType: string(ds.Type()),
			Environment: res.Environment, SecretPath: res.SecretPath, ProjectID: res.ProjectID,
		}})
	return &dynamicSecretWithInputsRes{DynamicSecret: withInputs(res, toDynamicSecretWithMetadata(res.DynamicSecret))}, nil
}

func (h *Handler) list(ctx context.Context, req *listReq) (*listRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	loc := location(req.ProjectSlug, req.EnvironmentSlug, req.Path)
	found, projectID, err := h.svc.List(ctx, actor, loc)
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, projectID, auditlog.Event{Type: auditlog.EventTypeListDynamicSecrets,
		Metadata: auditlog.ListDynamicSecretsEventMetadata{
			Environment: loc.Environment, SecretPath: loc.Path, ProjectID: projectID,
		}})
	res := &listRes{DynamicSecrets: make([]DynamicSecret, len(found))}
	for i, ds := range found {
		res.DynamicSecrets[i] = toDynamicSecretWithMetadata(ds)
	}
	return res, nil
}

func (h *Handler) listLeases(ctx context.Context, req *getReq) (*leasesRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	res, leases, err := h.svc.ListLeases(ctx, actor, service.GetInput{
		Location: location(req.ProjectSlug, req.EnvironmentSlug, req.Path), Name: req.Name,
	})
	if err != nil {
		return nil, err
	}
	ds := res.DynamicSecret
	h.audit.Record(ctx, actor, res.ProjectID, auditlog.Event{Type: auditlog.EventTypeListDynamicSecretLeases,
		Metadata: auditlog.ListDynamicSecretLeasesEventMetadata{
			DynamicSecretName: ds.Name(), DynamicSecretID: ds.ID().String(), DynamicSecretType: string(ds.Type()),
			Environment: res.Environment, SecretPath: res.SecretPath, ProjectID: res.ProjectID, LeaseCount: len(leases),
		}})
	out := &leasesRes{Leases: make([]Lease, len(leases))}
	for i, l := range leases {
		out.Leases[i] = toLease(l)
	}
	return out, nil
}
