// Package handler exposes deployment metadata over HTTP.
// Spec: backend/src/server/routes/v1/instance-router.ts.
package handler

import (
	"context"
	"net/http"

	instanceconfigmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	"github.com/infisical/api/internal/domain/platform/instancedeployment/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type InstanceConfig interface {
	GetOverridableEnv(ctx context.Context) (*instanceconfigmodels.OverridableEnv, error)
}

type Deployment interface {
	AwsAccountID(ctx context.Context, credentials *service.AwsCredentials) (*string, error)
}

type Handler struct {
	config     InstanceConfig
	deployment Deployment
}

func New(config InstanceConfig, deployment Deployment) *Handler {
	return &Handler{config: config, deployment: deployment}
}

type awsMetadata struct {
	AccountID *string `json:"accountId" doc:"The AWS account ID Infisical acts as when it assumes an IAM role in your AWS account, for example for an AWS App Connection. Name this account as the trusted principal in the role's trust policy. Null when the instance has no AWS identity."`
}

type awsMetadataRes struct {
	Metadata awsMetadata `json:"metadata"`
}

func (h *Handler) awsMetadata(ctx context.Context, _ *route.Empty) (*awsMetadataRes, error) {
	env, err := h.config.GetOverridableEnv(ctx)
	if err != nil {
		return nil, err
	}
	var credentials *service.AwsCredentials
	accessKeyID, secretAccessKey := env.Get("INF_APP_CONNECTION_AWS_ACCESS_KEY_ID"), env.Get("INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY")
	if accessKeyID != "" && secretAccessKey != "" {
		credentials = &service.AwsCredentials{AccessKeyID: accessKeyID, SecretAccessKey: secretAccessKey}
	}
	accountID, err := h.deployment.AwsAccountID(ctx, credentials)
	if err != nil {
		return nil, err
	}
	return &awsMetadataRes{Metadata: awsMetadata{AccountID: accountID}}, nil
}

// Register mounts under /api/v1/instance. The route is authenticated, unlike /api/status: the AWS account
// ID helps an outsider enumerate IAM roles in that account.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, awsMetadataRes]{
		Method: http.MethodGet, Path: "/deployment/aws/metadata",
		OperationID: "getInstanceDeploymentAwsMetadata", Tags: []string{"Instance"},
		Description: "Get details about the AWS account the Infisical instance runs as, such as the account ID to trust in an IAM role's trust policy. If Infisical can't reach AWS STS to find out, the request fails instead of returning a null account ID.",
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler:     h.awsMetadata,
	})
}
