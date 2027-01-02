package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// LoginTarget is the resource a login is for, as its owner loaded it.
type LoginTarget struct {
	Resource     models.ResourceRef
	OrgID        string
	ResourceName string
}

func (t LoginTarget) context() models.LoginContext {
	return models.LoginContext{ResourceID: t.Resource.ID, OrgID: t.OrgID, ResourceName: t.ResourceName}
}

type AwsLogin struct {
	ConfigID     string
	PrincipalArn string
	AccountID    string
}

// VerifyAws checks a signed STS GetCallerIdentity request against the
// resource's AWS auth config. A refusal is a *models.LoginRefusalError.
func (s *Service) VerifyAws(ctx context.Context, target LoginTarget, request awssts.SignedRequest) (*AwsLogin, error) {
	lc := target.context()
	binding, err := s.loginBinding(ctx, target.Resource, lc, models.MethodAws, "AWS")
	if err != nil {
		return nil, err
	}
	config := binding.Config().Aws
	// A stored config always has an id; one without is treated as missing rather than reported with an empty id.
	if config == nil || config.ID() == "" {
		return nil, notConfigured(models.ReasonConfigMissing, target.Resource, lc, "AWS")
	}
	account, arn, err := s.deps.AwsSts.GetCallerIdentity(ctx, request, lc)
	if err != nil {
		return nil, err
	}
	if err := config.AssertCallerAllowed(account, arn, lc); err != nil {
		return nil, err
	}
	return &AwsLogin{ConfigID: config.ID(), PrincipalArn: arn, AccountID: account}, nil
}

type GcpLogin struct {
	ConfigID            string
	ServiceAccountEmail string
	// ProjectID and Zone are empty unless the token came from a Compute Engine instance.
	ProjectID string
	Zone      string
}

// VerifyGcp checks a GCE ID token or IAM-signed JWT, whose audience must be
// the resource id, against the resource's GCP auth config.
func (s *Service) VerifyGcp(ctx context.Context, target LoginTarget, jwt string) (*GcpLogin, error) {
	lc := target.context()
	binding, err := s.loginBinding(ctx, target.Resource, lc, models.MethodGcp, "GCP")
	if err != nil {
		return nil, err
	}
	config := binding.Config().Gcp
	if config == nil || config.ID() == "" {
		return nil, notConfigured(models.ReasonConfigMissing, target.Resource, lc, "GCP")
	}
	caller, err := s.deps.GcpTokens.Verify(ctx, config.Type(), jwt, target.Resource.ID, lc)
	if err != nil {
		return nil, err
	}
	if err := config.AssertCallerAllowed(caller, lc); err != nil {
		return nil, err
	}
	return &GcpLogin{ConfigID: config.ID(), ServiceAccountEmail: caller.Email, ProjectID: caller.ProjectID, Zone: caller.Zone}, nil
}

type KubernetesLogin struct {
	ConfigID           string
	Namespace          string
	ServiceAccountName string
}

// VerifyKubernetes has the cluster review a service account token and checks
// the result against the resource's Kubernetes auth config. proxyResolver is
// needed only when the review is proxied through a gateway or pool.
func (s *Service) VerifyKubernetes(ctx context.Context, target LoginTarget, jwt string, proxyResolver KubernetesProxyResolver) (*KubernetesLogin, error) {
	lc := target.context()
	binding, err := s.loginBinding(ctx, target.Resource, lc, models.MethodKubernetes, "Kubernetes")
	if err != nil {
		return nil, err
	}
	config := binding.Config().Kubernetes
	if config == nil || config.ID() == "" {
		return nil, notConfigured(models.ReasonConfigMissing, target.Resource, lc, "Kubernetes")
	}
	rec := config.Record()

	caCertificate, tokenReviewerJwt := "", ""
	if len(rec.EncryptedKubernetesCaCertificate) > 0 || len(rec.EncryptedKubernetesTokenReviewerJwt) > 0 {
		cipher, err := s.deps.OrgDataKeys.OrgCipher(ctx, target.OrgID)
		if err != nil {
			return nil, err
		}
		ca, err := decryptOptional(cipher, rec.EncryptedKubernetesCaCertificate)
		if err != nil {
			return nil, err
		}
		reviewer, err := decryptOptional(cipher, rec.EncryptedKubernetesTokenReviewerJwt)
		if err != nil {
			return nil, err
		}
		caCertificate, tokenReviewerJwt = deref(ca), deref(reviewer)
	}

	isGatewayReviewer := config.IsGatewayReviewer()
	executor, err := s.kubernetesTarget(ctx, &kubernetesRoute{
		orgID: target.OrgID, isProxied: config.IsProxied(), isGatewayReviewer: isGatewayReviewer,
		kubernetesHost: rec.KubernetesHost, gatewayV2ID: rec.GatewayV2ID, gatewayPoolID: rec.GatewayPoolID,
		caCertificate: caCertificate, verifyTLSCertificate: rec.VerifyTLSCertificate,
	}, proxyResolver)
	if err != nil {
		return nil, err
	}
	reviewed, err := s.deps.Kubernetes.ReviewServiceAccountToken(ctx, &kubernetes.TokenReview{
		Jwt: jwt, Target: executor, TokenReviewerJwt: tokenReviewerJwt, IsGatewayReviewer: isGatewayReviewer,
		AllowedAudience: rec.AllowedAudience, Login: lc,
	})
	if err != nil {
		return nil, err
	}
	if err := config.AssertServiceAccountAllowed(reviewed, lc); err != nil {
		return nil, err
	}
	return &KubernetesLogin{ConfigID: config.ID(), Namespace: reviewed.Namespace, ServiceAccountName: reviewed.ServiceAccountName}, nil
}

// VerifiedEnrollmentToken is a presented token that is valid and not yet consumed.
type VerifiedEnrollmentToken struct {
	Resource          models.ResourceRef
	EnrollmentTokenID string
}

// VerifyEnrollmentToken only reads (apart from dropping an expired token).
// The owner consumes the token inside its own transaction through
// Within(tx).ConsumeEnrollmentToken.
func (s *Service) VerifyEnrollmentToken(ctx context.Context, token string, expected models.ResourceType) (*VerifiedEnrollmentToken, error) {
	enrollmentToken, err := s.deps.EnrollmentTokens.FindByHash(ctx, models.HashEnrollmentToken(token))
	if err != nil {
		return nil, err
	}
	if enrollmentToken == nil {
		return nil, errutil.BadRequest("Invalid enrollment token")
	}
	if enrollmentToken.IsExpired(s.now()) {
		if _, err := s.deps.EnrollmentTokens.DeleteByID(ctx, enrollmentToken.ID()); err != nil {
			s.logger.WarnContext(ctx, "failed to delete expired enrollment token", slog.Any("error", err))
		}
		return nil, errutil.BadRequest("Enrollment token has expired")
	}
	// Primary: a token is usually presented seconds after its binding is created.
	binding, err := s.deps.Bindings.FindByID(ctx, enrollmentToken.BindingID(), pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if binding == nil {
		return nil, errutil.BadRequest("Enrollment token is not linked to a resource")
	}
	resource := binding.Resource()
	if resource.Type != expected {
		return nil, errutil.BadRequest("Enrollment token belongs to a %s, not a %s", resource.Type, expected)
	}
	return &VerifiedEnrollmentToken{Resource: resource, EnrollmentTokenID: enrollmentToken.ID()}, nil
}

func notConfigured(reason models.LoginFailureReason, resource models.ResourceRef, lc models.LoginContext, methodLabel string) error {
	return models.RefuseLogin(reason, resource.Type.Label()+" is not configured for "+methodLabel+" authentication", lc, nil)
}

func (s *Service) loginBinding(ctx context.Context, resource models.ResourceRef, lc models.LoginContext, method models.MethodType, methodLabel string) (*models.Binding, error) {
	binding, err := s.deps.Bindings.FindByResource(ctx, resource, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if binding == nil || binding.Method() != method {
		return nil, notConfigured(models.ReasonMethodMismatch, resource, lc, methodLabel)
	}
	return binding, nil
}
