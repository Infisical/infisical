package service

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	kubernetesRetiredGatewaySuffix      = " is attached to a gateway created on the legacy gateway system, which is no longer supported. Deploy a new gateway under Organization Settings > Networking and select it, or remove the gateway to connect directly."
	kubernetesTemplateManagedMessage    = "This identity's Kubernetes auth connection settings are managed by an auth template. Update the template to change them, or unlink the template by setting templateId to null."
	kubernetesTemplateJWTRepointMessage = "This identity still uses the token reviewer JWT copied from its auth template, so its Kubernetes connection settings (host, gateway, gateway pool, CA certificate, or TLS verification) cannot be changed. Supply your own tokenReviewerJwt with this change, or set tokenReviewerJwt to null to remove the stored one."
	kubernetesJWTRepointMessage         = "Changing the Kubernetes host, gateway, gateway pool, CA certificate, or TLS verification requires supplying tokenReviewerJwt, because the stored token reviewer JWT cannot be read back. Send the reviewer JWT with this change, or set tokenReviewerJwt to null to remove the stored one."
)

type KubernetesLoginInput struct {
	IdentityID       string
	JWT              string
	OrganizationSlug *string
}

type KubernetesLogin struct {
	IssuedLogin
	Auth *models.KubernetesAuth
}

func (s *Service) LoginKubernetes(ctx context.Context, in KubernetesLoginInput) (*KubernetesLogin, error) {
	kubernetesAuth, err := s.deps.Stores.Kubernetes.FindByIdentityID(ctx, in.IdentityID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if kubernetesAuth == nil {
		return nil, errutil.NotFound("Kubernetes auth method not found for identity, did you configure Kubernetes auth?")
	}
	if kubernetesAuth.IsPinnedToRetiredGateway() {
		return nil, errutil.BadRequest("This Kubernetes auth method%s", kubernetesRetiredGatewaySuffix)
	}
	issued, err := s.deps.Login.Login(ctx, &LoginInput{
		IdentityID: in.IdentityID, AuthMethod: auth.IdentityAuthMethodKubernetes, OrganizationSlug: in.OrganizationSlug,
		Policy: kubernetesAuth.Policy(),
		Verify: func(ctx context.Context, identity *mi.Identity) (*VerifiedLogin, error) {
			review, err := s.reviewKubernetesToken(ctx, kubernetesAuth, identity, in.JWT)
			if err != nil {
				return nil, err
			}
			if review == nil {
				return nil, errutil.BadRequest("Failed to review token")
			}
			if !review.HasStatus {
				return nil, errors.New("Cannot use 'in' operator to search for 'error' in undefined") //nolint:staticcheck // the message clients already receive for an answer without a status
			}
			if review.Error != nil {
				return nil, identity.LoginRefusal(*review.Error, "token_review_error", "KubernetesTokenReviewError")
			}
			if !review.Authenticated {
				return nil, identity.LoginRefusal("Kubernetes token not authenticated", "token_not_authenticated", "KubernetesTokenReviewError")
			}
			namespace, name, ok := models.KubernetesServiceAccount(review.Username)
			if !ok {
				return nil, errutil.BadRequest("Invalid Kubernetes service account username format: \"%s\". Expected format: system:serviceaccount:<namespace>:<name>", review.Username).
					WithName("KubernetesUsernameParseError")
			}
			if refusal := kubernetesAuth.ReviewRefusal(namespace, name, review.Audiences); refusal != nil {
				return nil, identity.LoginRefusal(refusal.Message, refusal.ReasonCode, "")
			}
			return &VerifiedLogin{IdentityAuth: mi.IdentityAuthDetails{Kubernetes: &auth.AuthKubernetes{Namespace: namespace, Name: name}}}, nil
		},
	})
	if err != nil {
		// A refusal this login or the API server hop raised goes out as is; anything else is reported
		// as a failed Kubernetes login with its message.
		var known *errutil.Error
		if errors.As(err, &known) && (known.Status == http.StatusBadRequest || known.Status == http.StatusUnauthorized || known.Status == http.StatusNotFound) {
			return nil, err
		}
		s.logger.ErrorContext(ctx, "Unexpected error during Kubernetes auth login", slog.Any("identityId", in.IdentityID), slog.Any("error", err))
		message := err.Error()
		if known != nil {
			message = known.Message
		}
		if message == "" {
			message = "An unexpected error occurred during Kubernetes authentication"
		}
		return nil, errutil.BadRequest("%s", message).WithName("KubernetesAuthLoginError").WithErr(err)
	}
	return &KubernetesLogin{IssuedLogin: *issued, Auth: kubernetesAuth}, nil
}

// reviewKubernetesToken has the token reviewed where the config says: by the gateway's own service
// account, or by the API server, reached directly or tunneled through the config's gateway. A
// config with a gateway never falls back to a direct connection.
func (s *Service) reviewKubernetesToken(ctx context.Context, kubernetesAuth *models.KubernetesAuth, identity *mi.Identity, serviceAccountJWT string) (*KubernetesReview, error) {
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, identity.OrgID())
	if err != nil {
		return nil, err
	}
	caCert, err := decryptOptional(cipher, kubernetesAuth.EncryptedCACertificate())
	if err != nil {
		return nil, err
	}
	route := KubernetesGatewayRoute{
		GatewayPoolID: kubernetesAuth.GatewayPoolID(), CACert: caCert, VerifyTLSCertificate: kubernetesAuth.VerifyTLSCertificate(),
	}
	if route.GatewayPoolID == nil {
		route.GatewayID = kubernetesAuth.GatewayID()
	}
	hasGateway := kubernetesAuth.GatewayID() != nil || kubernetesAuth.GatewayPoolID() != nil
	request := KubernetesReviewRequest{
		IdentityID: kubernetesAuth.IdentityID(), ServiceAccountJWT: serviceAccountJWT, AllowedAudience: kubernetesAuth.AllowedAudience(),
	}

	switch models.KubernetesTokenReviewMode(kubernetesAuth.TokenReviewMode()) {
	case models.KubernetesReviewGateway:
		if !hasGateway {
			return nil, errutil.BadRequest("Gateway or Gateway Pool is required when token review mode is set to Gateway")
		}
		request.Target, request.UseGatewayServiceAccount = s.deps.KubernetesGateways.Target(route), true
		return s.deps.Kubernetes.Review(ctx, &request)
	case models.KubernetesReviewAPI:
		host, port, ok := kubernetesAuth.APIServerTarget()
		if !ok {
			return nil, errutil.BadRequest("Kubernetes host is required when token review mode is set to API")
		}
		// Without a stored reviewer the presented token reviews itself.
		request.ReviewerJWT = serviceAccountJWT
		if kubernetesAuth.HasTokenReviewerJWT() {
			if request.ReviewerJWT, err = decryptOptional(cipher, kubernetesAuth.EncryptedTokenReviewerJWT()); err != nil {
				return nil, err
			}
		}
		if hasGateway {
			route.TargetHost, route.TargetPort = host, port
			if route.TargetPort == 0 {
				route.TargetPort = 443
			}
			request.Target = s.deps.KubernetesGateways.Target(route)
		} else {
			request.Target = s.deps.Kubernetes.DirectTarget(kubernetesAuth.KubernetesHost(), caCert, kubernetesAuth.VerifyTLSCertificate())
		}
		return s.deps.Kubernetes.Review(ctx, &request)
	}
	return nil, errutil.BadRequest("Invalid token review mode: %s", kubernetesAuth.TokenReviewMode())
}

// KubernetesConfig is a Kubernetes Auth config with what its API shape adds to the row.
type KubernetesConfig struct {
	Auth   *models.KubernetesAuth
	OrgID  string
	CACert string
}

type KubernetesAttachInput struct {
	IdentityID           string
	TemplateID           *uuid.UUID
	KubernetesHost       *string
	CACert               *string
	VerifyTLSCertificate *bool
	TokenReviewerJWT     *string
	TokenReviewMode      *string
	AllowedNamespaces    string
	AllowedNames         string
	AllowedAudience      *string
	GatewayID            *uuid.UUID
	GatewayPoolID        *uuid.UUID
	Policy               PolicyInput
}

// kubernetesConnection is the connection a config is being given, from the request or a template.
type kubernetesConnection struct {
	mode          models.KubernetesTokenReviewMode
	host          string
	caCert        string
	verifyTLS     bool
	reviewerJWT   string
	gatewayID     *uuid.UUID
	gatewayPoolID *uuid.UUID
}

func (s *Service) AttachKubernetes(ctx context.Context, actor *auth.Identity, in *KubernetesAttachInput) (*KubernetesConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to add kubernetes auth to identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if managed.has(auth.IdentityAuthMethodKubernetes) {
		return nil, errutil.BadRequest("Failed to add Kubernetes Auth to already configured identity")
	}
	policy, err := s.newPolicy(ctx, managed.OrgID, in.Policy)
	if err != nil {
		return nil, err
	}

	conn := kubernetesConnection{
		mode: models.KubernetesReviewAPI, host: orEmpty(in.KubernetesHost), caCert: orEmpty(in.CACert),
		reviewerJWT: orEmpty(in.TokenReviewerJWT), gatewayID: in.GatewayID, gatewayPoolID: in.GatewayPoolID,
	}
	if in.TokenReviewMode != nil {
		conn.mode = models.KubernetesTokenReviewMode(*in.TokenReviewMode)
	}
	verifyTLS, allowedAudience := in.VerifyTLSCertificate, orEmpty(in.AllowedAudience)
	var template *KubernetesTemplate
	if in.TemplateID != nil {
		if template, err = s.linkedKubernetesTemplate(ctx, actor, managed.OrgID, *in.TemplateID); err != nil {
			return nil, err
		}
		conn, verifyTLS, allowedAudience = templateConnection(template), nil, template.AllowedAudience
	} else if conn.mode == models.KubernetesReviewAPI && conn.host == "" {
		return nil, errutil.BadRequest("%s", models.KubernetesHostRequiredMessage)
	}
	if template == nil {
		if conn.caCert != "" && verifyTLS != nil && !*verifyTLS && conn.mode == models.KubernetesReviewAPI {
			return nil, errutil.BadRequest("%s", models.KubernetesTLSConflictMessage)
		}
		conn.verifyTLS = conn.caCert != ""
		if verifyTLS != nil {
			conn.verifyTLS = *verifyTLS
		}
	}

	attach := KubernetesGatewayAttach{OrgID: managed.OrgID}
	if template != nil {
		attach.InheritedFrom = fmt.Sprintf("Auth template '%s'", template.Name)
	}
	switch {
	case conn.gatewayID != nil:
		if err := s.deps.KubernetesGateways.AssertGatewayAttachable(ctx, actor, *conn.gatewayID, attach); err != nil {
			return nil, err
		}
		if err := s.probeKubernetesThroughGateway(ctx, *conn.gatewayID, &conn); err != nil {
			return nil, err
		}
	case conn.gatewayPoolID != nil:
		if err := s.deps.KubernetesGateways.AssertPoolAttachable(ctx, actor, *conn.gatewayPoolID, attach); err != nil {
			return nil, err
		}
		healthy, err := s.deps.KubernetesGateways.PickHealthyGateway(ctx, *conn.gatewayPoolID)
		if err != nil {
			return nil, err
		}
		if err := s.probeKubernetesThroughGateway(ctx, healthy, &conn); err != nil {
			return nil, err
		}
	case conn.mode == models.KubernetesReviewAPI && conn.host != "":
		if err := s.probeKubernetesDirectly(ctx, conn.host, conn.host, &conn); err != nil {
			return nil, err
		}
	}

	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	settings := models.KubernetesSettings{
		TokenReviewMode: string(conn.mode), AllowedNamespaces: in.AllowedNamespaces, AllowedNames: in.AllowedNames,
		AllowedAudience: allowedAudience, GatewayPoolID: conn.gatewayPoolID, VerifyTLSCertificate: conn.verifyTLS,
		ReviewerJWTFromTemplate: template != nil && conn.reviewerJWT != "",
	}
	if conn.host != "" {
		settings.KubernetesHost = &conn.host
	}
	if conn.gatewayPoolID == nil {
		settings.GatewayID = conn.gatewayID
	}
	if template != nil {
		settings.TemplateID = &template.ID
	}
	if settings.EncryptedTokenReviewerJWT, err = encryptOptional(cipher, conn.reviewerJWT); err != nil {
		return nil, err
	}
	if settings.EncryptedCACertificate, err = encryptOptional(cipher, conn.caCert); err != nil {
		return nil, err
	}
	kubernetesAuth := models.NewKubernetesAuth(managed.Identity.ID(), policy, &settings, time.Now())
	config := &KubernetesConfig{OrgID: managed.OrgID, CACert: conn.caCert}
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodKubernetes, changeAdded, func(ctx context.Context, stores Stores) error {
		if template != nil {
			if err := assertTemplateUnchanged(ctx, stores.TemplateLocks, template.ID, template.Name, template.UpdatedAt); err != nil {
				return err
			}
		}
		config.Auth, err = stores.Kubernetes.Insert(ctx, kubernetesAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	return config, nil
}

func encryptOptional(cipher Cipher, plain string) ([]byte, error) {
	if plain == "" {
		return nil, nil
	}
	return cipher.Encrypt([]byte(plain))
}

func templateConnection(t *KubernetesTemplate) kubernetesConnection {
	conn := kubernetesConnection{
		mode: models.KubernetesTokenReviewMode(t.TokenReviewMode), host: t.KubernetesHost, caCert: t.CACert,
		verifyTLS: t.CACert != "", reviewerJWT: t.TokenReviewerJWT, gatewayID: t.GatewayID, gatewayPoolID: t.GatewayPoolID,
	}
	if t.VerifyTLSCertificate != nil {
		conn.verifyTLS = *t.VerifyTLSCertificate
	}
	return conn
}

// linkedKubernetesTemplate loads a template to copy its connection from, refusing one whose
// connection could not be used as is.
func (s *Service) linkedKubernetesTemplate(ctx context.Context, actor *auth.Identity, orgID string, templateID uuid.UUID) (*KubernetesTemplate, error) {
	template, err := s.deps.KubernetesTemplates.ResolveForLink(ctx, actor, orgID, templateID)
	if err != nil {
		return nil, err
	}
	if template.RetiredGatewayID != nil && template.GatewayID == nil && template.GatewayPoolID == nil {
		return nil, errutil.BadRequest("Auth template '%s'%s", template.Name, kubernetesRetiredGatewaySuffix)
	}
	conn := templateConnection(template)
	issues := models.ValidateKubernetesConnection(models.KubernetesConnectionFields{
		TokenReviewMode: conn.mode, KubernetesHost: conn.host, CACert: conn.caCert, VerifyTLSCertificate: &conn.verifyTLS,
		HasGateway: conn.gatewayID != nil, HasGatewayPool: conn.gatewayPoolID != nil,
	})
	if len(issues) > 0 {
		return nil, errutil.BadRequest("Cannot use auth template '%s': %s. The template's gateway or gateway pool may have been deleted; update the template's connection settings and try again.",
			template.Name, issues[0].Message)
	}
	if (conn.mode == "" || conn.mode == models.KubernetesReviewAPI) && conn.host != "" && conn.gatewayID == nil && conn.gatewayPoolID == nil {
		if err := s.deps.KubernetesTemplates.AssertDirectHostAllowed(ctx, conn.host); err != nil {
			return nil, err
		}
	}
	return template, nil
}

// probeKubernetesThroughGateway checks the connection from the gateway's side: its own service
// account in gateway mode, the API server it tunnels to in API mode.
func (s *Service) probeKubernetesThroughGateway(ctx context.Context, gatewayID uuid.UUID, conn *kubernetesConnection) error {
	route := KubernetesGatewayRoute{GatewayID: &gatewayID}
	switch {
	case conn.mode == models.KubernetesReviewGateway:
		target := s.deps.KubernetesGateways.Target(route)
		if err := s.deps.Kubernetes.ValidateHostConnectivity(ctx, target, true); err != nil {
			return err
		}
		return s.deps.Kubernetes.ValidateTokenReviewerPermissions(ctx, target, "", true)
	case conn.mode == models.KubernetesReviewAPI && conn.host != "":
		host, port, err := models.KubernetesHostPort(conn.host)
		if err != nil {
			return errutil.BadRequest("Invalid URL")
		}
		route.TargetHost, route.TargetPort, route.CACert, route.VerifyTLSCertificate = host, port, conn.caCert, conn.verifyTLS
		target := s.deps.KubernetesGateways.Target(route)
		if err := s.deps.Kubernetes.ValidateHostConnectivity(ctx, target, true); err != nil {
			return err
		}
		if conn.reviewerJWT != "" {
			return s.deps.Kubernetes.ValidateTokenReviewerPermissions(ctx, target, conn.reviewerJWT, true)
		}
	}
	return nil
}

// probeKubernetesDirectly checks connectivity to connectivityHost (skipped when empty) and the
// reviewer JWT's permission on reviewerHost (skipped without a reviewer or host).
func (s *Service) probeKubernetesDirectly(ctx context.Context, connectivityHost, reviewerHost string, conn *kubernetesConnection) error {
	if connectivityHost != "" {
		target := s.deps.Kubernetes.DirectTarget(connectivityHost, conn.caCert, conn.verifyTLS)
		if err := s.deps.Kubernetes.ValidateHostConnectivity(ctx, target, false); err != nil {
			return err
		}
	}
	if conn.reviewerJWT != "" && reviewerHost != "" {
		target := s.deps.Kubernetes.DirectTarget(reviewerHost, conn.caCert, conn.verifyTLS)
		return s.deps.Kubernetes.ValidateTokenReviewerPermissions(ctx, target, conn.reviewerJWT, false)
	}
	return nil
}

// KubernetesUpdateInput is a partial update. The Set/Remove/Unlink flags carry an explicit null,
// which means something different from leaving the field out.
type KubernetesUpdateInput struct {
	IdentityID     string
	TemplateID     *uuid.UUID
	UnlinkTemplate bool
	// SetKubernetesHost with a nil KubernetesHost clears the host.
	SetKubernetesHost      bool
	KubernetesHost         *string
	CACert                 *string
	VerifyTLSCertificate   *bool
	TokenReviewerJWT       *string
	RemoveTokenReviewerJWT bool
	TokenReviewMode        *string
	AllowedNamespaces      *string
	AllowedNames           *string
	AllowedAudience        *string
	// SetGateway / SetGatewayPool with a nil id detach.
	SetGateway     bool
	GatewayID      *uuid.UUID
	SetGatewayPool bool
	GatewayPoolID  *uuid.UUID
	Policy         PolicyInput
}

func sameUUID(a, b *uuid.UUID) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func (s *Service) UpdateKubernetes(ctx context.Context, actor *auth.Identity, in *KubernetesUpdateInput) (*KubernetesConfig, error) {
	if in.TokenReviewerJWT != nil && *in.TokenReviewerJWT == "" {
		in.TokenReviewerJWT = nil
	}
	managed, err := s.assertCanManage(ctx, actor, in.IdentityID, ActionEditAuth, "Failed to update kubernetes auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	var kubernetesAuth *models.KubernetesAuth
	if managed.has(auth.IdentityAuthMethodKubernetes) {
		if kubernetesAuth, err = s.deps.Stores.Kubernetes.FindByIdentityID(ctx, in.IdentityID, pgtx.Primary); err != nil {
			return nil, err
		}
	}
	if kubernetesAuth == nil {
		return nil, errutil.BadRequest("Failed to update Kubernetes Auth")
	}
	policy, err := s.changedPolicy(ctx, managed.OrgID, kubernetesAuth.Policy(), in.Policy)
	if err != nil {
		return nil, err
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	storedCACert, err := decryptOptional(cipher, kubernetesAuth.EncryptedCACertificate())
	if err != nil {
		return nil, err
	}

	var template *KubernetesTemplate
	current := kubernetesAuth.TemplateID()
	switch {
	case in.TemplateID != nil && !sameUUID(in.TemplateID, current):
		if template, err = s.linkedKubernetesTemplate(ctx, actor, managed.OrgID, *in.TemplateID); err != nil {
			return nil, err
		}
		conn := templateConnection(template)
		mode := string(conn.mode)
		in.SetKubernetesHost, in.KubernetesHost = true, nil
		if conn.host != "" {
			in.KubernetesHost = &conn.host
		}
		in.TokenReviewMode, in.VerifyTLSCertificate, in.AllowedAudience, in.CACert = &mode, &conn.verifyTLS, &template.AllowedAudience, &conn.caCert
		in.SetGateway, in.GatewayID, in.SetGatewayPool, in.GatewayPoolID = true, conn.gatewayID, true, conn.gatewayPoolID
		in.TokenReviewerJWT, in.RemoveTokenReviewerJWT = nil, conn.reviewerJWT == ""
		if conn.reviewerJWT != "" {
			in.TokenReviewerJWT = &conn.reviewerJWT
		}
	case in.TemplateID == nil && !in.UnlinkTemplate && current != nil:
		if in.SetKubernetesHost || in.CACert != nil || in.VerifyTLSCertificate != nil || in.TokenReviewerJWT != nil || in.RemoveTokenReviewerJWT ||
			in.TokenReviewMode != nil || in.AllowedAudience != nil || in.SetGateway || in.SetGatewayPool {
			return nil, errutil.BadRequest("%s", kubernetesTemplateManagedMessage)
		}
	}

	changesGateway := in.SetGateway || in.SetGatewayPool
	// The gateway the config ends up with when the request changes either one: a pool wins.
	var nextGatewayID *uuid.UUID
	if in.GatewayPoolID == nil {
		nextGatewayID = in.GatewayID
	}

	// A stored reviewer JWT cannot be read back, so a request that keeps it may not point the
	// connection somewhere else: that would hand the JWT to a host its owner never approved.
	if template == nil && kubernetesAuth.HasTokenReviewerJWT() && in.TokenReviewerJWT == nil && !in.RemoveTokenReviewerJWT {
		storedHost := kubernetesAuth.Record().KubernetesHost
		repoints := (in.SetKubernetesHost && (in.KubernetesHost == nil) != (storedHost == nil)) ||
			(in.SetKubernetesHost && in.KubernetesHost != nil && storedHost != nil && *in.KubernetesHost != *storedHost) ||
			(changesGateway && (!sameUUID(nextGatewayID, kubernetesAuth.StoredGatewayID()) || !sameUUID(in.GatewayPoolID, kubernetesAuth.GatewayPoolID()))) ||
			(in.VerifyTLSCertificate != nil && *in.VerifyTLSCertificate != kubernetesAuth.VerifyTLSCertificate()) ||
			(in.CACert != nil && *in.CACert != storedCACert)
		if repoints {
			if kubernetesAuth.ReviewerJWTFromTemplate() {
				return nil, errutil.BadRequest("%s", kubernetesTemplateJWTRepointMessage)
			}
			return nil, errutil.BadRequest("%s", kubernetesJWTRepointMessage)
		}
	}

	attach := KubernetesGatewayAttach{OrgID: managed.OrgID, PreviousGatewayID: kubernetesAuth.GatewayID()}
	if template != nil {
		attach.InheritedFrom = fmt.Sprintf("Auth template '%s'", template.Name)
	}
	if in.GatewayID != nil {
		if err := s.deps.KubernetesGateways.AssertGatewayAttachable(ctx, actor, *in.GatewayID, attach); err != nil {
			return nil, err
		}
	}
	if in.GatewayPoolID != nil {
		if err := s.deps.KubernetesGateways.AssertPoolAttachable(ctx, actor, *in.GatewayPoolID, attach); err != nil {
			return nil, err
		}
	}
	if kubernetesAuth.IsPinnedToRetiredGateway() && !changesGateway {
		return nil, errutil.BadRequest("This Kubernetes auth method%s", kubernetesRetiredGatewaySuffix)
	}

	// The connection as it will be stored, for the cross-field rules and the probes.
	effective := kubernetesConnection{
		mode: models.KubernetesTokenReviewMode(kubernetesAuth.TokenReviewMode()), host: kubernetesAuth.KubernetesHost(),
		caCert: storedCACert, verifyTLS: kubernetesAuth.VerifyTLSCertificate(), reviewerJWT: orEmpty(in.TokenReviewerJWT),
		gatewayPoolID: kubernetesAuth.GatewayPoolID(),
	}
	if in.TokenReviewMode != nil {
		effective.mode = models.KubernetesTokenReviewMode(*in.TokenReviewMode)
	}
	if in.SetKubernetesHost {
		effective.host = orEmpty(in.KubernetesHost)
	}
	if in.SetGatewayPool {
		effective.gatewayPoolID = in.GatewayPoolID
	}
	if effective.gatewayPoolID == nil {
		effective.gatewayID = kubernetesAuth.GatewayID()
		if in.SetGateway {
			effective.gatewayID = in.GatewayID
		}
	}
	if in.CACert != nil {
		effective.caCert = *in.CACert
	}
	// Supplying a CA certificate turns verification on unless the request says otherwise.
	verifyTLS := in.VerifyTLSCertificate
	if verifyTLS == nil && in.CACert != nil && *in.CACert != "" {
		on := true
		verifyTLS = &on
	}
	if verifyTLS != nil {
		effective.verifyTLS = *verifyTLS
	}
	if effective.mode == models.KubernetesReviewAPI {
		if effective.verifyTLS && effective.caCert == "" {
			return nil, errutil.BadRequest("%s", models.KubernetesCACertRequiredMessage)
		}
		if !effective.verifyTLS && effective.caCert != "" {
			return nil, errutil.BadRequest("%s", models.KubernetesTLSConflictMessage)
		}
	}

	probeGatewayID := effective.gatewayID
	if probeGatewayID == nil && effective.gatewayPoolID != nil {
		healthy, err := s.deps.KubernetesGateways.PickHealthyGateway(ctx, *effective.gatewayPoolID)
		if err != nil {
			return nil, err
		}
		probeGatewayID = &healthy
	}
	if probeGatewayID != nil {
		err = s.probeKubernetesThroughGateway(ctx, *probeGatewayID, &effective)
	} else if effective.mode == models.KubernetesReviewAPI {
		// Only a host the request sends is probed for connectivity; the reviewer is probed on the
		// host the config ends up with.
		err = s.probeKubernetesDirectly(ctx, orEmpty(in.KubernetesHost), effective.host, &effective)
	}
	if err != nil {
		return nil, err
	}

	changes := models.KubernetesChanges{
		SetKubernetesHost: in.SetKubernetesHost, KubernetesHost: in.KubernetesHost, TokenReviewMode: in.TokenReviewMode,
		AllowedNamespaces: in.AllowedNamespaces, AllowedNames: in.AllowedNames, AllowedAudience: in.AllowedAudience,
		VerifyTLSCertificate: verifyTLS, UnlinkTemplate: in.UnlinkTemplate,
	}
	if template != nil {
		changes.LinkTemplateID = &template.ID
	}
	if changesGateway {
		changes.Gateway = &models.KubernetesGatewayChange{GatewayID: nextGatewayID, GatewayPoolID: in.GatewayPoolID}
	}
	if in.CACert != nil {
		changes.CACert = &models.KubernetesCACertChange{}
		if changes.CACert.Encrypted, err = encryptOptional(cipher, *in.CACert); err != nil {
			return nil, err
		}
	}
	switch {
	case in.TokenReviewerJWT != nil:
		changes.ReviewerJWT = &models.KubernetesReviewerJWTChange{FromTemplate: template != nil}
		if changes.ReviewerJWT.Encrypted, err = cipher.Encrypt([]byte(*in.TokenReviewerJWT)); err != nil {
			return nil, err
		}
	case in.RemoveTokenReviewerJWT:
		changes.ReviewerJWT = &models.KubernetesReviewerJWTChange{}
	}
	kubernetesAuth.Update(&changes, policy)

	config := &KubernetesConfig{OrgID: managed.OrgID}
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodKubernetes, changeUpdated, func(ctx context.Context, stores Stores) error {
		if template != nil {
			if err := assertTemplateUnchanged(ctx, stores.TemplateLocks, template.ID, template.Name, template.UpdatedAt); err != nil {
				return err
			}
		}
		config.Auth, err = stores.Kubernetes.Update(ctx, kubernetesAuth)
		return err
	})
	if err != nil {
		return nil, err
	}
	if config.CACert, err = decryptOptional(cipher, config.Auth.EncryptedCACertificate()); err != nil {
		return nil, err
	}
	return config, nil
}

func (s *Service) GetKubernetes(ctx context.Context, actor *auth.Identity, identityID string) (*KubernetesConfig, error) {
	managed, err := s.assertCanAccess(ctx, actor, identityID, ActionRead)
	if err != nil {
		return nil, err
	}
	kubernetesAuth, err := s.deps.Stores.Kubernetes.FindByIdentityID(ctx, identityID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if kubernetesAuth == nil {
		return nil, errutil.NotFound("Failed to find Kubernetes Auth for identity with ID %s", identityID)
	}
	if !managed.has(auth.IdentityAuthMethodKubernetes) {
		return nil, errutil.BadRequest("The identity does not have Kubernetes Auth attached")
	}
	cipher, err := s.deps.OrgCipher.OrganizationCipher(ctx, managed.OrgID)
	if err != nil {
		return nil, err
	}
	caCert, err := decryptOptional(cipher, kubernetesAuth.EncryptedCACertificate())
	if err != nil {
		return nil, err
	}
	return &KubernetesConfig{Auth: kubernetesAuth, OrgID: managed.OrgID, CACert: caCert}, nil
}

func (s *Service) RevokeKubernetes(ctx context.Context, actor *auth.Identity, identityID string) (*KubernetesConfig, error) {
	managed, err := s.assertCanManage(ctx, actor, identityID, ActionRevokeAuth, "Failed to revoke kubernetes auth of identity with more privileged role")
	if err != nil {
		return nil, err
	}
	if !managed.has(auth.IdentityAuthMethodKubernetes) {
		return nil, errutil.BadRequest("The identity does not have kubernetes auth")
	}
	config := &KubernetesConfig{OrgID: managed.OrgID}
	err = s.runChange(ctx, actor, managed, auth.IdentityAuthMethodKubernetes, changeRemoved, func(ctx context.Context, stores Stores) error {
		if config.Auth, err = stores.Kubernetes.DeleteByIdentityID(ctx, identityID); err != nil {
			return err
		}
		if config.Auth == nil {
			return errutil.BadRequest("The identity does not have kubernetes auth")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return config, nil
}
