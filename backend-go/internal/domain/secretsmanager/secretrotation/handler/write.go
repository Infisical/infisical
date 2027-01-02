package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type (
	rotateAtBody struct {
		Hours   int `json:"hours" validate:"min=0,max=23"`
		Minutes int `json:"minutes" validate:"min=0,max=59"`
	}
	createReq struct {
		Body struct {
			Name                  string          `json:"name"`
			ProjectID             string          `json:"projectId" validate:"required"`
			Description           *string         `json:"description" validate:"omitempty,max=256"`
			ConnectionID          uuid.UUID       `json:"connectionId" validate:"required"`
			Environment           string          `json:"environment"`
			SecretPath            string          `json:"secretPath" validate:"required"`
			IsAutoRotationEnabled *bool           `json:"isAutoRotationEnabled"`
			RotationInterval      int             `json:"rotationInterval" validate:"min=1"`
			RotateAtUTC           *rotateAtBody   `json:"rotateAtUtc"`
			Parameters            json.RawMessage `json:"parameters" validate:"required"`
			SecretsMapping        json.RawMessage `json:"secretsMapping" validate:"required"`
			TemporaryParameters   json.RawMessage `json:"temporaryParameters"`
		}
	}
	updateReq struct {
		RotationID uuid.UUID `path:"rotationId"`
		Body       struct {
			Name *string `json:"name"`
			// Description is raw so an explicit null (clear it) differs from an absent key.
			Description           json.RawMessage `json:"description"`
			IsAutoRotationEnabled *bool           `json:"isAutoRotationEnabled"`
			RotationInterval      *int            `json:"rotationInterval" validate:"omitempty,min=1"`
			RotateAtUTC           *rotateAtBody   `json:"rotateAtUtc"`
			Parameters            json.RawMessage `json:"parameters"`
			SecretsMapping        json.RawMessage `json:"secretsMapping"`
		}
	}
	moveReq struct {
		RotationID uuid.UUID `path:"rotationId"`
		Body       struct {
			DestinationEnvironment string `json:"destinationEnvironment"`
			DestinationSecretPath  string `json:"destinationSecretPath"`
			OverwriteDestination   bool   `json:"overwriteDestination"`
		}
	}
)

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// validateSlug is slugSchema({ field }) of the TS backend.
func validateSlug(value, field string, max int) error {
	switch {
	case value == "":
		return errutil.Invalid(field+" field must be at least 1 lowercase character", field)
	case len(value) > max:
		return errutil.Invalid(field+" field must be at most "+itoa(max)+" lowercase characters", field)
	case !slugPattern.MatchString(value):
		return errutil.Invalid(field+" field can only contain lowercase letters, numbers, and hyphens", field)
	}
	return nil
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func trimSecretPath(path string) string {
	path = strings.TrimSpace(path)
	if len(path) > 1 {
		path = strings.TrimSuffix(path, "/")
	}
	return path
}

func toRotateAt(b *rotateAtBody) *models.RotateAtUTC {
	if b == nil {
		return nil
	}
	return &models.RotateAtUTC{Hours: b.Hours, Minutes: b.Minutes}
}

func rawObject(raw json.RawMessage) map[string]any {
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return out
}

func (h *Handler) registerWrites(r *route.Router, t models.Type, prefix, id string) {
	route.Register(r, route.Route[createReq, rotationRes]{
		Method: http.MethodPost, Path: prefix,
		OperationID: "create" + id + "Rotation", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Validate: func(_ context.Context, req *createReq) error {
			req.Body.Name = strings.TrimSpace(req.Body.Name)
			req.Body.Environment = strings.TrimSpace(req.Body.Environment)
			if err := validateSlug(req.Body.Name, "name", 64); err != nil {
				return err
			}
			if err := validateSlug(req.Body.Environment, "environment", 64); err != nil {
				return err
			}
			params, err := t.NormalizeParameters(req.Body.Parameters)
			if err != nil {
				return err
			}
			req.Body.Parameters = params
			return t.AssertTemporaryParameters(req.Body.Parameters, req.Body.TemporaryParameters)
		},
		Handler: func(ctx context.Context, req *createReq) (*rotationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := req.Body
			mapping, err := models.ParseSecretsMapping(b.SecretsMapping)
			if err != nil {
				return nil, err
			}
			in := service.CreateInput{
				Type: t, Name: b.Name, Description: b.Description, ProjectID: strings.TrimSpace(b.ProjectID),
				ConnectionID: b.ConnectionID, Environment: b.Environment, SecretPath: trimSecretPath(b.SecretPath),
				IsAutoRotationEnabled: b.IsAutoRotationEnabled == nil || *b.IsAutoRotationEnabled,
				RotationInterval:      b.RotationInterval, Parameters: b.Parameters, SecretsMapping: mapping,
				TemporaryParameters: b.TemporaryParameters,
			}
			if at := toRotateAt(b.RotateAtUTC); at != nil {
				in.RotateAt = *at
			}
			v, err := h.svc.Create(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			meta := auditlog.CreateSecretRotationEventMetadata{
				Type: string(t), Name: b.Name, ConnectionID: b.ConnectionID.String(), SecretPath: in.SecretPath,
				Environment: b.Environment, Parameters: rawObject(b.Parameters), SecretsMapping: rawObject(b.SecretsMapping),
				Description: b.Description, RotationInterval: &b.RotationInterval,
				IsAutoRotationEnabled: &in.IsAutoRotationEnabled, TemporaryParameters: rawObject(b.TemporaryParameters),
				RotationID: v.Rotation.ID().String(),
			}
			if b.RotateAtUTC != nil {
				meta.RotateAtUtc = &auditlog.CreateSecretRotationEventMetadataRotateAtUtc{Hours: b.RotateAtUTC.Hours, Minutes: b.RotateAtUTC.Minutes}
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: v.Rotation.ProjectID(),
				Event:     auditlog.Event{Type: auditlog.EventTypeCreateSecretRotation, Metadata: meta},
			})
			return &rotationRes{SecretRotation: toRotation(v)}, nil
		},
	})

	route.Register(r, route.Route[updateReq, rotationRes]{
		Method: http.MethodPatch, Path: prefix + "/{rotationId}",
		OperationID: "update" + id + "Rotation", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Validate: func(_ context.Context, req *updateReq) error {
			if req.Body.Name == nil {
				return nil
			}
			name := strings.TrimSpace(*req.Body.Name)
			req.Body.Name = &name
			return validateSlug(name, "name", 64)
		},
		Handler: func(ctx context.Context, req *updateReq) (*rotationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := req.Body
			u := models.Update{
				Name: b.Name, IsAutoRotationEnabled: b.IsAutoRotationEnabled, RotationInterval: b.RotationInterval,
				RotateAt: toRotateAt(b.RotateAtUTC),
			}
			if len(b.Description) > 0 {
				var description *string
				if err := json.Unmarshal(b.Description, &description); err != nil {
					return nil, errutil.Invalid("Expected string, received "+string(b.Description), "description")
				}
				if description != nil {
					trimmed := strings.TrimSpace(*description)
					if len(trimmed) > 256 {
						return nil, errutil.Invalid("Description cannot exceed 256 characters", "description")
					}
					description = &trimmed
				}
				u.Description = &description
			}
			if len(b.Parameters) > 0 && string(b.Parameters) != "null" {
				params, err := t.NormalizeParameters(b.Parameters)
				if err != nil {
					return nil, err
				}
				u.Parameters = params
			}
			if len(b.SecretsMapping) > 0 && string(b.SecretsMapping) != "null" {
				if u.SecretsMapping, err = models.ParseSecretsMapping(b.SecretsMapping); err != nil {
					return nil, err
				}
			}
			v, err := h.svc.Update(ctx, actor, service.UpdateInput{Type: t, ID: req.RotationID, Update: u})
			if err != nil {
				return nil, err
			}
			return &rotationRes{SecretRotation: toRotation(v)}, nil
		},
	})

	route.Register(r, route.Route[moveReq, rotationRes]{
		Method: http.MethodPost, Path: prefix + "/{rotationId}/move",
		OperationID: "move" + id + "Rotation", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Validate: func(_ context.Context, req *moveReq) error {
			req.Body.DestinationEnvironment = strings.TrimSpace(req.Body.DestinationEnvironment)
			req.Body.DestinationSecretPath = strings.TrimSpace(req.Body.DestinationSecretPath)
			if req.Body.DestinationEnvironment == "" {
				return errutil.Invalid("Destination environment required", "destinationEnvironment")
			}
			if req.Body.DestinationSecretPath == "" {
				return errutil.Invalid("Destination secret path required", "destinationSecretPath")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *moveReq) (*rotationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := req.Body
			res, err := h.svc.Move(ctx, actor, service.MoveInput{
				Type: t, ID: req.RotationID, DestinationEnvironment: b.DestinationEnvironment,
				DestinationSecretPath: b.DestinationSecretPath, OverwriteDestination: b.OverwriteDestination,
			})
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: res.Rotation.Rotation.ProjectID(),
				Event: auditlog.Event{Type: auditlog.EventTypeMoveSecretRotation, Metadata: auditlog.MoveSecretRotationEventMetadata{
					Type: string(t), RotationID: req.RotationID.String(), SourceEnvironment: res.SourceEnvironment,
					SourceSecretPath: res.SourceSecretPath, DestinationEnvironment: b.DestinationEnvironment,
					DestinationSecretPath: b.DestinationSecretPath,
				}},
			})
			return &rotationRes{SecretRotation: toRotation(res.Rotation)}, nil
		},
	})

	route.Register(r, route.Route[byIDReq, rotationRes]{
		Method: http.MethodPost, Path: prefix + "/{rotationId}/rotate-secrets",
		OperationID: "rotate" + id + "Rotation", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *byIDReq) (*rotationRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			v, err := h.svc.RotateSecrets(ctx, actor, t, req.RotationID)
			if err != nil {
				return nil, err
			}
			return &rotationRes{SecretRotation: toRotation(v)}, nil
		},
	})

	route.Register(r, route.Route[byIDReq, route.Empty]{
		Method: http.MethodPost, Path: prefix + "/{rotationId}/check-credentials", Status: http.StatusNoContent,
		OperationID: "check" + id + "RotationCredentials", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *byIDReq) (*route.Empty, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			return &route.Empty{}, h.svc.CheckCredentials(ctx, actor, t, req.RotationID)
		},
	})

	if t == models.TypeUnixLinuxLocalAccount {
		h.registerReconcile(r, t, prefix, id)
	}
}

type reconcileRes struct {
	Message        string   `json:"message"`
	Reconciled     bool     `json:"reconciled"`
	SecretRotation Rotation `json:"secretRotation"`
}

func (h *Handler) registerReconcile(r *route.Router, t models.Type, prefix, id string) {
	route.Register(r, route.Route[byIDReq, reconcileRes]{
		Method: http.MethodPost, Path: prefix + "/{rotationId}/reconcile",
		OperationID: "reconcile" + id + "Rotation", Tags: tags, RateLimit: route.WriteLimit, Auth: authModes,
		Handler: func(ctx context.Context, req *byIDReq) (*reconcileRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			res, err := h.svc.ReconcileLocalAccount(ctx, actor, t, req.RotationID)
			if err != nil {
				return nil, err
			}
			h.audit.Record(ctx, actor, &auditlog.RecordInput{
				ProjectID: res.View.Rotation.ProjectID(),
				Event: auditlog.Event{Type: auditlog.EventTypeReconcileSecretRotation, Metadata: auditlog.ReconcileSecretRotationEventMetadata{
					Type: string(t), RotationID: req.RotationID.String(), Reconciled: res.Reconciled,
				}},
			})
			return &reconcileRes{Message: res.Message, Reconciled: res.Reconciled, SecretRotation: toRotation(res.View)}, nil
		},
	})
}
