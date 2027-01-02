// Package handler declares the /api/v1/integration routes.
package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/integration/models"
	"github.com/infisical/api/internal/domain/secretsmanager/integration/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/fn"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// NativeIntegrationDeprecationMessage answers every attempt to create a native integration.
const NativeIntegrationDeprecationMessage = "Native Integrations are being retired on August 19, 2027 and new ones can no longer be created. " +
	"Use Secret Syncs instead: https://infisical.com/docs/integrations/secret-syncs/native-integrations-migration. " +
	"If the service you need isn't available as a Secret Sync, contact team@infisical.com. " +
	"Your existing integrations keep working until then."

type AuditLog interface {
	Record(ctx context.Context, actor *auth.Identity, in *audit.RecordInput)
}

type Handler struct {
	svc   *service.Service
	audit AuditLog
}

func New(svc *service.Service, auditLog AuditLog) *Handler {
	return &Handler{svc: svc, audit: auditLog}
}

var authModes = route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)

type environmentJSON struct {
	Slug string `json:"slug"`
	Name string `json:"name"`
	ID   string `json:"id"`
}

type integrationJSON struct {
	ID                  string           `json:"id"`
	IsActive            bool             `json:"isActive"`
	URL                 *string          `json:"url"`
	App                 *string          `json:"app"`
	AppID               *string          `json:"appId"`
	TargetEnvironment   *string          `json:"targetEnvironment"`
	TargetEnvironmentID *string          `json:"targetEnvironmentId"`
	TargetService       *string          `json:"targetService"`
	TargetServiceID     *string          `json:"targetServiceId"`
	Owner               *string          `json:"owner"`
	Path                *string          `json:"path"`
	Region              *string          `json:"region"`
	Scope               *string          `json:"scope"`
	Integration         string           `json:"integration"`
	Metadata            map[string]any   `json:"metadata"`
	IntegrationAuthID   string           `json:"integrationAuthId"`
	EnvID               string           `json:"envId"`
	SecretPath          string           `json:"secretPath"`
	CreatedAt           time.Time        `json:"createdAt"`
	UpdatedAt           time.Time        `json:"updatedAt"`
	LastUsed            *time.Time       `json:"lastUsed"`
	IsSynced            *bool            `json:"isSynced"`
	SyncMessage         *string          `json:"syncMessage"`
	LastSyncJobID       *string          `json:"lastSyncJobId"`
	Environment         *environmentJSON `json:"environment,omitempty"`
}

func toJSON(in *models.Integration, withEnvironment bool) integrationJSON {
	out := integrationJSON{
		ID: in.ID, IsActive: in.IsActive, URL: in.URL, App: in.App, AppID: in.AppID,
		TargetEnvironment: in.TargetEnvironment, TargetEnvironmentID: in.TargetEnvironmentID,
		TargetService: in.TargetService, TargetServiceID: in.TargetServiceID, Owner: in.Owner, Path: in.Path,
		Region: in.Region, Scope: in.Scope, Integration: string(in.Kind), Metadata: in.Metadata,
		IntegrationAuthID: in.IntegrationAuthID, EnvID: in.Environment.ID, SecretPath: in.SecretPath,
		CreatedAt: in.CreatedAt, UpdatedAt: in.UpdatedAt, LastUsed: in.LastUsed, IsSynced: in.IsSynced,
		SyncMessage: in.SyncMessage, LastSyncJobID: in.LastSyncJobID,
	}
	if withEnvironment {
		out.Environment = &environmentJSON{Slug: in.Environment.Slug, Name: in.Environment.Name, ID: in.Environment.ID}
	}
	return out
}

type integrationRes struct {
	Integration integrationJSON `json:"integration"`
}

type createReq struct {
	Body json.RawMessage
}

type idReq struct {
	IntegrationID string `path:"integrationId" doc:"The ID of the integration object."`
}

type gcpLabel struct {
	LabelName  string `json:"labelName"`
	LabelValue string `json:"labelValue"`
}

type awsTag struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type octopusScopeValues struct {
	Environment  []string `json:"Environment,omitempty"`
	Action       []string `json:"Action,omitempty"`
	Channel      []string `json:"Channel,omitempty"`
	Machine      []string `json:"Machine,omitempty"`
	ProcessOwner []string `json:"ProcessOwner,omitempty"`
	Role         []string `json:"Role,omitempty"`
}

// metadataJSON lists the keys the TS schema keeps; unknown keys are dropped like Zod strips them.
type metadataJSON struct {
	InitialSyncBehavior      *string             `json:"initialSyncBehavior,omitempty"`
	SecretPrefix             *string             `json:"secretPrefix,omitempty"`
	SecretSuffix             *string             `json:"secretSuffix,omitempty"`
	MappingBehavior          *string             `json:"mappingBehavior,omitempty" validate:"omitempty,oneof=one-to-one many-to-one"`
	ShouldAutoRedeploy       *bool               `json:"shouldAutoRedeploy,omitempty"`
	SecretGCPLabel           *gcpLabel           `json:"secretGCPLabel,omitempty"`
	SecretAWSTag             []awsTag            `json:"secretAWSTag,omitempty"`
	AzureLabel               *string             `json:"azureLabel,omitempty"`
	GithubVisibility         *string             `json:"githubVisibility,omitempty" validate:"omitempty,oneof=selected private all"`
	GithubVisibilityRepoIDs  []string            `json:"githubVisibilityRepoIds,omitempty"`
	KMSKeyID                 *string             `json:"kmsKeyId,omitempty"`
	ShouldDisableDelete      *bool               `json:"shouldDisableDelete,omitempty"`
	ShouldEnableDelete       *bool               `json:"shouldEnableDelete,omitempty"`
	ShouldMaskSecrets        *bool               `json:"shouldMaskSecrets,omitempty"`
	ShouldProtectSecrets     *bool               `json:"shouldProtectSecrets,omitempty"`
	MetadataSyncMode         *string             `json:"metadataSyncMode,omitempty" validate:"omitempty,oneof=custom secret-metadata"`
	OctopusDeployScopeValues *octopusScopeValues `json:"octopusDeployScopeValues,omitempty"`
}

func (m *metadataJSON) asMap() (map[string]any, error) {
	if m == nil {
		return nil, nil
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

type updateReq struct {
	IntegrationID string `path:"integrationId" doc:"The ID of the integration object."`
	Body          struct {
		App               *string       `json:"app" doc:"The name of the external integration providers app entity that you want to sync secrets with. Used in Netlify, GitHub, Vercel integrations."`
		AppID             *string       `json:"appId" doc:"The ID of the external integration providers app entity that you want to sync secrets with. Used in Netlify, GitHub, Vercel integrations."`
		IsActive          *bool         `json:"isActive" doc:"Whether the integration should be active or disabled."`
		SecretPath        *string       `json:"secretPath" doc:"The path of the secrets to sync secrets from."`
		TargetEnvironment *string       `json:"targetEnvironment" doc:"The target environment of the integration provider. Used in cloudflare pages, TeamCity, Gitlab integrations."`
		Owner             *string       `json:"owner" doc:"External integration providers service entity owner. Used in Github."`
		Environment       *string       `json:"environment" doc:"The environment of the integration."`
		Path              *string       `json:"path" doc:"Path to save the synced secrets. Used by Gitlab, AWS Parameter Store, Vault."`
		Metadata          *metadataJSON `json:"metadata"`
		Region            *string       `json:"region" doc:"AWS region to sync secrets to."`
	}
}

type deleteReq struct {
	IntegrationID                  string  `path:"integrationId" doc:"The ID of the integration object."`
	ShouldDeleteIntegrationSecrets *string `query:"shouldDeleteIntegrationSecrets" validate:"omitempty,oneof=true false" enum:"true,false"`
}

func trimSpace(s string) string { return strings.TrimSpace(s) }

func trimmed(v *string) *string {
	if v == nil {
		return nil
	}
	s := trimSpace(*v)
	return &s
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[createReq, integrationRes]{
		Method: http.MethodPost, Path: "/", OperationID: "createIntegration", Tags: []string{"Integrations"},
		Description: "Create an integration to sync secrets", RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(context.Context, *createReq) (*integrationRes, error) {
			return nil, errutil.BadRequest(NativeIntegrationDeprecationMessage)
		},
	})

	route.Register(r, route.Route[updateReq, integrationRes]{
		Method: http.MethodPatch, Path: "/{integrationId}", OperationID: "updateIntegration", Tags: []string{"Integrations"},
		Description: "Update an integration by integration id", RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *updateReq) (*integrationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			secretPath := "/"
			if req.Body.SecretPath != nil {
				secretPath = fn.RemoveTrailingSlash(trimSpace(*req.Body.SecretPath))
			}
			metadata, err := req.Body.Metadata.asMap()
			if err != nil {
				return nil, errutil.BadRequest("Invalid metadata").WithErr(err)
			}
			in, err := h.svc.Update(ctx, actor, req.IntegrationID, &models.Retarget{
				Environment: trimmed(req.Body.Environment), SecretPath: secretPath, IsActive: req.Body.IsActive,
				App: trimmed(req.Body.App), AppID: trimmed(req.Body.AppID), TargetEnvironment: trimmed(req.Body.TargetEnvironment),
				Owner: trimmed(req.Body.Owner), Region: trimmed(req.Body.Region), Path: trimmed(req.Body.Path), Metadata: metadata,
			})
			if err != nil {
				return nil, err
			}
			return &integrationRes{Integration: toJSON(in, true)}, nil
		},
	})

	route.Register(r, route.Route[idReq, integrationRes]{
		Method: http.MethodGet, Path: "/{integrationId}", OperationID: "getIntegration", Tags: []string{"Integrations"},
		Description: "Get an integration by integration id", RateLimit: route.ReadLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *idReq) (*integrationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in, err := h.svc.Get(ctx, actor, req.IntegrationID)
			if err != nil {
				return nil, err
			}
			var role *string
			if in.UsesAWSRole() {
				if role, err = h.svc.AWSIAMRole(ctx, actor, req.IntegrationID); err != nil {
					return nil, err
				}
			}
			out := toJSON(in, true)
			out.Metadata = in.DisplayMetadata(role)
			return &integrationRes{Integration: out}, nil
		},
	})

	route.Register(r, route.Route[deleteReq, integrationRes]{
		Method: http.MethodDelete, Path: "/{integrationId}", OperationID: "deleteIntegration", Tags: []string{"Integrations"},
		Description: "Remove an integration using the integration object ID", RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *deleteReq) (*integrationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			deleteSecrets := req.ShouldDeleteIntegrationSecrets != nil && *req.ShouldDeleteIntegrationSecrets == "true"
			in, err := h.svc.Delete(ctx, actor, req.IntegrationID, deleteSecrets)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: in.ProjectID, Event: audit.Event{
				Type: audit.EventTypeDeleteIntegration,
				Metadata: audit.DeleteIntegrationEventMetadata{
					IntegrationID: in.ID, Integration: string(in.Kind), Environment: in.Environment.Slug,
					SecretPath: in.SecretPath, URL: in.URL, App: in.App, AppID: in.AppID,
					TargetEnvironment: in.TargetEnvironment, TargetEnvironmentID: in.TargetEnvironmentID,
					TargetService: in.TargetService, TargetServiceID: in.TargetServiceID, Path: in.Path,
					Region: in.Region, ShouldDeleteIntegrationSecrets: &deleteSecrets,
				},
			}})
			return &integrationRes{Integration: toJSON(in, false)}, nil
		},
	})

	route.Register(r, route.Route[idReq, integrationRes]{
		Method: http.MethodPost, Path: "/{integrationId}/sync", OperationID: "syncIntegration", Tags: []string{"Integrations"},
		Description: "Manually trigger sync of an integration by integration id", RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *idReq) (*integrationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in, err := h.svc.Sync(ctx, actor, req.IntegrationID)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &audit.RecordInput{ProjectID: in.ProjectID, Event: audit.Event{
				Type: audit.EventTypeManualSyncIntegration,
				Metadata: audit.ManualSyncIntegrationEventMetadata{
					IntegrationID: in.ID, Integration: string(in.Kind), Environment: in.Environment.Slug,
					SecretPath: in.SecretPath, URL: in.URL, App: in.App, AppID: in.AppID,
					TargetEnvironment: in.TargetEnvironment, TargetEnvironmentID: in.TargetEnvironmentID,
					TargetService: in.TargetService, TargetServiceID: in.TargetServiceID, Path: in.Path, Region: in.Region,
				},
			}})
			return &integrationRes{Integration: toJSON(in, false)}, nil
		},
	})
}
