package service

import (
	"context"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/domain/platform/resourceauth/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const unreachableProxyMessage = "The gateway selected to review Kubernetes tokens is not reachable. It must be enrolled and connected before another gateway can authenticate through it."

// KubernetesProxyRequest describes a review to tunnel through a gateway or pool.
type KubernetesProxyRequest struct {
	OrgID         string
	GatewayV2ID   string
	GatewayPoolID string
	// KubernetesHost is empty in gateway review mode, where the gateway calls its own API server.
	KubernetesHost       string
	CaCertificate        string
	VerifyTLSCertificate bool
}

// KubernetesProxyResolver builds the executor for a review proxied through a
// gateway or pool. Gateway owns it: it checks the gateway or pool belongs to
// the org and opens the tunnel. A proxied config is refused when the caller
// passes none.
type KubernetesProxyResolver func(ctx context.Context, request KubernetesProxyRequest) (kubernetes.Target, error)

type AwsInput struct {
	AllowedPrincipalArns string
	AllowedAccountIDs    string
}

type GcpInput struct {
	Type                   models.GcpAuthType
	AllowedServiceAccounts string
	AllowedProjects        string
	AllowedZones           string
}

// KubernetesDestinationInput is what decides where a TokenReview is sent and
// with which credential. A nil CaCertificate or TokenReviewerJwt means "keep
// the stored value"; an empty TokenReviewMode means api.
type KubernetesDestinationInput struct {
	// KubernetesHost is empty only in gateway review mode.
	KubernetesHost       string
	CaCertificate        *string
	TokenReviewerJwt     *string
	VerifyTLSCertificate bool
	TokenReviewMode      models.KubernetesTokenReviewMode
	GatewayV2ID          string
	GatewayPoolID        string
}

type KubernetesInput struct {
	KubernetesDestinationInput
	AllowedNamespaces string
	AllowedNames      string
	AllowedAudience   string
}

// SetMethodInput is the auth method to switch a resource to. Exactly the
// field of Method is set; none for the token method.
type SetMethodInput struct {
	Method     models.MethodType
	Aws        *AwsInput
	Gcp        *GcpInput
	Kubernetes *KubernetesInput
}

// EncryptedSecret is one Kubernetes secret after encryption. Keep leaves the
// stored value alone; otherwise Ciphertext replaces it, nil clearing it.
type EncryptedSecret struct {
	Keep       bool
	Ciphertext []byte
}

// EncryptedKubernetesSecrets is what EncryptKubernetesSecrets returns.
type EncryptedKubernetesSecrets struct {
	CaCertificate    EncryptedSecret
	TokenReviewerJwt EncryptedSecret
}

// BindInput is SetMethodInput with the Kubernetes secrets already encrypted
// (EncryptKubernetesSecrets, before the caller's transaction).
type BindInput struct {
	SetMethodInput
	KubernetesSecrets EncryptedKubernetesSecrets
}

type AwsView struct {
	ID                   string
	AllowedPrincipalArns string
	AllowedAccountIDs    string
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

type GcpView struct {
	ID                     string
	Type                   models.GcpAuthType
	AllowedServiceAccounts string
	AllowedProjects        string
	AllowedZones           string
	CreatedAt              time.Time
	UpdatedAt              time.Time
}

// KubernetesView round-trips the CA certificate because it is public key
// material. The reviewer JWT is a live cluster credential, so only its
// presence is reported.
type KubernetesView struct {
	ID string
	// KubernetesHost is empty when the review runs through a gateway's own service account.
	KubernetesHost       string
	TokenReviewMode      models.KubernetesTokenReviewMode
	GatewayID            string
	GatewayPoolID        string
	AllowedNamespaces    string
	AllowedNames         string
	AllowedAudience      string
	VerifyTLSCertificate bool
	CaCertificate        string
	HasTokenReviewerJwt  bool
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

type IdentityView struct {
	IdentityID string
	// IdentityName is nil when the identity no longer exists.
	IdentityName *string
}

// AuthMethodView is a resource's auth method as its owner's routes show it.
// The field of Method is set; none for the token method.
type AuthMethodView struct {
	Method     models.MethodType
	Aws        *AwsView
	Gcp        *GcpView
	Kubernetes *KubernetesView
	Identity   *IdentityView
}

// GetView returns nil when nothing is configured. A legacy identity-bound
// resource returns the identity view with the identity's name: the identity
// is the authoritative legacy-state signal and overrides any binding. Read
// from the primary right after committing a bind, where a lagging replica
// would miss it.
func (s *Service) GetView(ctx context.Context, resource models.ResourceRef, orgID, legacyIdentityID string, from pgtx.ReadFrom) (*AuthMethodView, error) {
	if legacyIdentityID != "" {
		name, err := s.deps.IdentityNames.FindName(ctx, legacyIdentityID)
		if err != nil {
			return nil, err
		}
		return &AuthMethodView{Method: models.MethodIdentity, Identity: &IdentityView{IdentityID: legacyIdentityID, IdentityName: name}}, nil
	}
	binding, err := s.deps.Bindings.FindByResource(ctx, resource, from)
	if err != nil || binding == nil {
		return nil, err
	}
	return s.toView(ctx, binding, orgID)
}

// FindMethod returns the configured method without opening its config, for
// revokes: a missing config row or a Kubernetes CA that no longer decrypts
// must not stop an admin from cutting off a token. "" when nothing is configured.
func (s *Service) FindMethod(ctx context.Context, resource models.ResourceRef) (models.MethodType, error) {
	binding, err := s.deps.Bindings.FindByResource(ctx, resource, pgtx.Replica)
	if err != nil || binding == nil {
		return "", err
	}
	return binding.Method(), nil
}

// SetMethodParams is one SetMethod call.
type SetMethodParams struct {
	Resource         models.ResourceRef
	OrgID            string
	LegacyIdentityID string
	AuthMethod       SetMethodInput
	ProxyResolver    KubernetesProxyResolver
}

// SetMethod switches the resource's auth method. It does not bump the
// resource's tokenVersion: running resources keep their JWT until they next enroll.
func (s *Service) SetMethod(ctx context.Context, in SetMethodParams) (*AuthMethodView, error) {
	resource, authMethod := in.Resource, in.AuthMethod
	if in.LegacyIdentityID != "" {
		label := strings.ToLower(resource.Type.Label())
		return nil, errutil.BadRequest("This %s is using legacy machine identity auth. Create a new %s with the desired auth method instead of migrating this one.", label, label)
	}

	var secrets EncryptedKubernetesSecrets
	if authMethod.Method == models.MethodKubernetes && authMethod.Kubernetes != nil {
		var err error
		if secrets, err = s.validateAndEncryptKubernetes(ctx, in); err != nil {
			return nil, err
		}
	}
	bind := BindInput{SetMethodInput: authMethod, KubernetesSecrets: secrets}

	var saved *models.Binding
	err := s.tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		// Two first saves for the same resource would both insert and one would hit the unique index.
		if err := st.Bindings.LockResource(ctx, resource); err != nil {
			return err
		}
		existing, err := st.Bindings.FindByResource(ctx, resource, pgtx.Primary)
		if err != nil {
			return err
		}
		if existing == nil {
			config, err := buildConfig(&bind, models.MethodConfig{})
			if err != nil {
				return err
			}
			binding, err := models.NewBinding(resource, authMethod.Method, config, s.now())
			if err != nil {
				return err
			}
			if err := st.Bindings.Insert(ctx, binding); err != nil {
				return err
			}
		} else {
			previousMethod := existing.Method()
			previous := models.MethodConfig{}
			if previousMethod == authMethod.Method {
				previous = existing.Config()
			}
			config, err := buildConfig(&bind, previous)
			if err != nil {
				return err
			}
			if err := existing.ChangeMethod(authMethod.Method, config, s.now()); err != nil {
				return err
			}
			if err := st.Bindings.Save(ctx, existing); err != nil {
				return err
			}
			if previousMethod == models.MethodToken && authMethod.Method != models.MethodToken {
				if _, err := st.EnrollmentTokens.DeleteForBinding(ctx, existing.ID()); err != nil {
					return err
				}
			}
		}
		saved, err = st.Bindings.FindByResource(ctx, resource, pgtx.Primary)
		return err
	})
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, errutil.NotFound("Auth method not found after set")
	}
	return s.toView(ctx, saved, in.OrgID)
}

// validateAndEncryptKubernetes probes the destination with the credentials
// that will actually be stored, then encrypts what the request carried. An
// omitted secret keeps the stored one, so validating with only what this
// request carried would check a different config than the one a resource
// later logs in with.
func (s *Service) validateAndEncryptKubernetes(ctx context.Context, in SetMethodParams) (EncryptedKubernetesSecrets, error) {
	none := EncryptedKubernetesSecrets{}
	input := in.AuthMethod.Kubernetes
	// Primary: a replica that has not seen a just-created binding would read as a method change and drop the
	// stored secrets.
	current, err := s.deps.Bindings.FindByResource(ctx, in.Resource, pgtx.Primary)
	if err != nil {
		return none, err
	}
	// Switching in from another method has no stored secret to preserve, so omitted means cleared.
	isMethodChange := current == nil || current.Method() != models.MethodKubernetes
	var stored *models.KubernetesConfig
	if !isMethodChange {
		stored = current.Config().Kubernetes
	}

	effective := input.KubernetesDestinationInput
	destinationChanged := false
	if !isMethodChange && (effective.CaCertificate == nil || effective.TokenReviewerJwt == nil) {
		cipher, err := s.deps.OrgDataKeys.OrgCipher(ctx, in.OrgID)
		if err != nil {
			return none, err
		}
		var storedCa *string
		if stored != nil {
			if storedCa, err = decryptOptional(cipher, stored.Record().EncryptedKubernetesCaCertificate); err != nil {
				return none, err
			}
		}
		destinationChanged = true
		if stored != nil {
			destinationChanged = stored.DestinationChangedFrom(models.KubernetesDestination{
				TokenReviewMode: input.TokenReviewMode, KubernetesHost: input.KubernetesHost, GatewayV2ID: input.GatewayV2ID,
				GatewayPoolID: input.GatewayPoolID, VerifyTLSCertificate: input.VerifyTLSCertificate, CaCertificate: input.CaCertificate,
			}, deref(storedCa))
		}
		// The CA is public key material, so it always carries over.
		if effective.CaCertificate == nil && storedCa != nil {
			effective.CaCertificate = storedCa
		}
		// Only reuse the stored token against a destination it has already been validated against.
		if effective.TokenReviewerJwt == nil && !destinationChanged && stored != nil {
			if effective.TokenReviewerJwt, err = decryptOptional(cipher, stored.Record().EncryptedKubernetesTokenReviewerJwt); err != nil {
				return none, err
			}
		}
	}
	if err := s.validateKubernetes(ctx, in.OrgID, effective, in.ProxyResolver); err != nil {
		return none, err
	}

	empty := ""
	ca, reviewer := input.CaCertificate, input.TokenReviewerJwt
	if ca == nil && isMethodChange {
		ca = &empty
	}
	// Dropped rather than carried over when the destination moves. Keeping it would have the next login send a
	// credential the operator never authorised for that address, and refusing the save instead just walls off an
	// ordinary host edit. The view reports it as no longer configured, so the change is visible.
	if reviewer == nil && (isMethodChange || destinationChanged) {
		reviewer = &empty
	}
	return s.EncryptKubernetesSecrets(ctx, in.OrgID, ca, reviewer)
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func decryptOptional(cipher Cipher, ciphertext []byte) (*string, error) {
	if len(ciphertext) == 0 {
		return nil, nil //nolint:nilnil // nothing stored is not an error
	}
	plain, err := cipher.Decrypt(ciphertext)
	if err != nil {
		return nil, errutil.InternalServer("Failed to decrypt Kubernetes auth secret").WithErrf("decryptOptional: %w", err)
	}
	text := string(plain)
	return &text, nil
}

// PreflightKubernetes is the config-time check of a Kubernetes destination.
// It makes network calls: call it before opening a transaction.
func (s *Service) PreflightKubernetes(ctx context.Context, orgID string, config KubernetesDestinationInput, proxyResolver KubernetesProxyResolver) error {
	return s.validateKubernetes(ctx, orgID, config, proxyResolver)
}

// EncryptKubernetesSecrets encrypts the secrets with the org data key; a nil
// secret is kept as stored and an empty one cleared. Call it before opening a
// transaction: the KMS round-trip must not hold a pool connection.
func (s *Service) EncryptKubernetesSecrets(ctx context.Context, orgID string, caCertificate, tokenReviewerJwt *string) (EncryptedKubernetesSecrets, error) {
	secrets := EncryptedKubernetesSecrets{CaCertificate: EncryptedSecret{Keep: true}, TokenReviewerJwt: EncryptedSecret{Keep: true}}
	if caCertificate == nil && tokenReviewerJwt == nil {
		return secrets, nil
	}
	cipher, err := s.deps.OrgDataKeys.OrgCipher(ctx, orgID)
	if err != nil {
		return secrets, err
	}
	encrypt := func(value *string) (EncryptedSecret, error) {
		if value == nil {
			return EncryptedSecret{Keep: true}, nil
		}
		if *value == "" {
			return EncryptedSecret{}, nil
		}
		ciphertext, err := cipher.Encrypt([]byte(*value))
		if err != nil {
			return EncryptedSecret{}, errutil.InternalServer("Failed to encrypt Kubernetes auth secret").WithErrf("EncryptKubernetesSecrets: %w", err)
		}
		return EncryptedSecret{Ciphertext: ciphertext}, nil
	}
	if secrets.CaCertificate, err = encrypt(caCertificate); err != nil {
		return secrets, err
	}
	if secrets.TokenReviewerJwt, err = encrypt(tokenReviewerJwt); err != nil {
		return secrets, err
	}
	return secrets, nil
}

// CanRevoke reports whether there is something to invalidate: a live JWT
// (tokenVersion > 0) or an unused enrollment token.
func (s *Service) CanRevoke(ctx context.Context, resource models.ResourceRef, tokenVersion int, legacyIdentityID string) (bool, error) {
	if legacyIdentityID != "" {
		return false, nil
	}
	if tokenVersion > 0 {
		return true, nil
	}
	binding, err := s.deps.Bindings.FindByResource(ctx, resource, pgtx.Replica)
	if err != nil || !binding.AcceptsEnrollmentTokens() {
		return false, err
	}
	return s.deps.EnrollmentTokens.HasPending(ctx, binding.ID())
}

// ListKubernetesReviewers returns the resources whose Kubernetes review is
// proxied through the gateway or pool, for Gateway's delete guard and chain walk.
func (s *Service) ListKubernetesReviewers(ctx context.Context, through store.KubernetesReviewer) ([]models.ResourceRef, error) {
	bindings, err := s.deps.Bindings.ListKubernetesReviewers(ctx, through)
	if err != nil {
		return nil, err
	}
	resources := make([]models.ResourceRef, 0, len(bindings))
	for _, binding := range bindings {
		resources = append(resources, binding.Resource())
	}
	return resources, nil
}

// KubernetesProxy is the gateway or pool a resource's Kubernetes review runs through.
type KubernetesProxy struct {
	GatewayV2ID     string
	GatewayPoolID   string
	TokenReviewMode models.KubernetesTokenReviewMode
}

// FindKubernetesProxyOf returns nil unless the resource uses Kubernetes auth.
// It reads the primary: owners compare it with an edit they are about to save.
func (s *Service) FindKubernetesProxyOf(ctx context.Context, resource models.ResourceRef) (*KubernetesProxy, error) {
	binding, err := s.deps.Bindings.FindByResource(ctx, resource, pgtx.Primary)
	if err != nil || binding == nil || binding.Config().Kubernetes == nil {
		return nil, err
	}
	rec := binding.Config().Kubernetes.Record()
	return &KubernetesProxy{GatewayV2ID: rec.GatewayV2ID, GatewayPoolID: rec.GatewayPoolID, TokenReviewMode: rec.TokenReviewMode}, nil
}

// Transaction is resource auth joined to an owner's transaction.
type Transaction struct {
	s  *Service
	tx pgtx.Runner[Stores]
}

// Within joins the owner's transaction: creating a resource with its binding,
// or enrolling one and consuming its token, commit or roll back together.
func (s *Service) Within(tx *pgtx.Tx) *Transaction {
	return &Transaction{s: s, tx: s.tx.Within(tx)}
}

// Bind creates the binding of a new resource.
func (t *Transaction) Bind(ctx context.Context, resource models.ResourceRef, authMethod *BindInput) error {
	return t.tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		config, err := buildConfig(authMethod, models.MethodConfig{})
		if err != nil {
			return err
		}
		binding, err := models.NewBinding(resource, authMethod.Method, config, t.s.now())
		if err != nil {
			return err
		}
		return st.Bindings.Insert(ctx, binding)
	})
}

// ConsumeEnrollmentToken deletes the token; a token already gone was used.
func (t *Transaction) ConsumeEnrollmentToken(ctx context.Context, enrollmentTokenID string) error {
	return t.tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		deleted, err := st.EnrollmentTokens.DeleteByID(ctx, enrollmentTokenID)
		if err != nil {
			return err
		}
		if !deleted {
			return errutil.BadRequest("Enrollment token has already been used")
		}
		return nil
	})
}

// DropPendingTokens deletes the resource's unused enrollment tokens (revoke).
func (t *Transaction) DropPendingTokens(ctx context.Context, resource models.ResourceRef) error {
	return t.tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		binding, err := st.Bindings.FindByResource(ctx, resource, pgtx.Primary)
		if err != nil || binding == nil {
			return err
		}
		_, err = st.EnrollmentTokens.DeleteForBinding(ctx, binding.ID())
		return err
	})
}

// buildConfig makes the config of the input's method. previous is the
// same-method config being replaced, whose stored Kubernetes secrets are kept
// where the input says so.
func buildConfig(in *BindInput, previous models.MethodConfig) (models.MethodConfig, error) {
	switch {
	case in.Method == models.MethodAws && in.Aws != nil:
		return models.MethodConfig{Aws: models.NewAwsConfig(in.Aws.AllowedPrincipalArns, in.Aws.AllowedAccountIDs)}, nil
	case in.Method == models.MethodGcp && in.Gcp != nil:
		gcp, err := models.NewGcpConfig(in.Gcp.Type, in.Gcp.AllowedServiceAccounts, in.Gcp.AllowedProjects, in.Gcp.AllowedZones)
		if err != nil {
			return models.MethodConfig{}, err
		}
		return models.MethodConfig{Gcp: gcp}, nil
	case in.Method == models.MethodKubernetes && in.Kubernetes != nil:
		k := in.Kubernetes
		rec := models.KubernetesConfigRecord{
			KubernetesHost: k.KubernetesHost, TokenReviewMode: k.TokenReviewMode, GatewayV2ID: k.GatewayV2ID, GatewayPoolID: k.GatewayPoolID,
			AllowedNamespaces: k.AllowedNamespaces, AllowedNames: k.AllowedNames, AllowedAudience: k.AllowedAudience,
			VerifyTLSCertificate:                k.VerifyTLSCertificate,
			EncryptedKubernetesCaCertificate:    in.KubernetesSecrets.CaCertificate.Ciphertext,
			EncryptedKubernetesTokenReviewerJwt: in.KubernetesSecrets.TokenReviewerJwt.Ciphertext,
		}
		if rec.TokenReviewMode == "" {
			rec.TokenReviewMode = models.TokenReviewModeAPI
		}
		if previous.Kubernetes != nil {
			stored := previous.Kubernetes.Record()
			if in.KubernetesSecrets.CaCertificate.Keep {
				rec.EncryptedKubernetesCaCertificate = stored.EncryptedKubernetesCaCertificate
			}
			if in.KubernetesSecrets.TokenReviewerJwt.Keep {
				rec.EncryptedKubernetesTokenReviewerJwt = stored.EncryptedKubernetesTokenReviewerJwt
			}
		}
		config, err := models.NewKubernetesConfig(&rec)
		if err != nil {
			return models.MethodConfig{}, err
		}
		return models.MethodConfig{Kubernetes: config}, nil
	}
	return models.MethodConfig{}, nil
}

// validateKubernetes runs the host check (when Infisical dials it directly),
// resolves the route to the API server, then probes it.
func (s *Service) validateKubernetes(ctx context.Context, orgID string, config KubernetesDestinationInput, proxyResolver KubernetesProxyResolver) error {
	isProxied := config.GatewayV2ID != "" || config.GatewayPoolID != ""
	if !isProxied && config.KubernetesHost != "" {
		if err := s.deps.Kubernetes.AssertHostAllowed(ctx, config.KubernetesHost); err != nil {
			return err
		}
	}
	isGatewayReviewer := isProxied && config.TokenReviewMode == models.TokenReviewModeGateway
	target, err := s.kubernetesTarget(ctx, kubernetesRoute{
		orgID: orgID, isProxied: isProxied, isGatewayReviewer: config.TokenReviewMode == models.TokenReviewModeGateway,
		kubernetesHost: config.KubernetesHost, gatewayV2ID: config.GatewayV2ID, gatewayPoolID: config.GatewayPoolID,
		caCertificate: deref(config.CaCertificate), verifyTLSCertificate: config.VerifyTLSCertificate,
	}, proxyResolver)
	if err != nil {
		return err
	}
	return s.deps.Kubernetes.ValidateReachable(ctx, kubernetes.ReachabilityCheck{
		Target: target, TokenReviewerJwt: deref(config.TokenReviewerJwt), IsGatewayReviewer: isGatewayReviewer,
	})
}

type kubernetesRoute struct {
	orgID                string
	isProxied            bool
	isGatewayReviewer    bool
	kubernetesHost       string
	gatewayV2ID          string
	gatewayPoolID        string
	caCertificate        string
	verifyTLSCertificate bool
}

// kubernetesTarget picks how to reach the API server: straight from
// Infisical, or through the caller's proxy resolver for a proxied config.
func (s *Service) kubernetesTarget(ctx context.Context, route kubernetesRoute, proxyResolver KubernetesProxyResolver) (kubernetes.Target, error) {
	if !route.isProxied {
		if route.kubernetesHost == "" {
			return kubernetes.Target{}, errutil.BadRequest("A Kubernetes host is required unless the review runs via a gateway.")
		}
		return s.deps.Kubernetes.DirectExecutor(route.kubernetesHost, route.caCertificate, route.verifyTLSCertificate), nil
	}
	// In gateway review mode the gateway calls its own API server, so no host is involved.
	proxiedHost := route.kubernetesHost
	if route.isGatewayReviewer {
		proxiedHost = ""
	} else if proxiedHost == "" {
		return kubernetes.Target{}, errutil.BadRequest("A Kubernetes host is required when the review mode is the token reviewer JWT.")
	}
	if proxyResolver == nil {
		return kubernetes.Target{}, errutil.BadRequest(unreachableProxyMessage)
	}
	return proxyResolver(ctx, KubernetesProxyRequest{
		OrgID: route.orgID, GatewayV2ID: route.gatewayV2ID, GatewayPoolID: route.gatewayPoolID, KubernetesHost: proxiedHost,
		CaCertificate: route.caCertificate, VerifyTLSCertificate: route.verifyTLSCertificate,
	})
}

func (s *Service) toView(ctx context.Context, binding *models.Binding, orgID string) (*AuthMethodView, error) {
	resourceType := binding.Resource().Type
	config := binding.Config()
	switch binding.Method() {
	case models.MethodAws:
		if config.Aws == nil {
			return nil, errutil.NotFound("AWS auth config missing for %s", resourceType)
		}
		rec := config.Aws.Record()
		return &AuthMethodView{Method: models.MethodAws, Aws: &AwsView{
			ID: rec.ID, AllowedPrincipalArns: rec.AllowedPrincipalArns, AllowedAccountIDs: rec.AllowedAccountIDs,
			CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
		}}, nil
	case models.MethodGcp:
		if config.Gcp == nil {
			return nil, errutil.NotFound("GCP auth config missing for %s", resourceType)
		}
		rec := config.Gcp.Record()
		return &AuthMethodView{Method: models.MethodGcp, Gcp: &GcpView{
			ID: rec.ID, Type: config.Gcp.Type(), AllowedServiceAccounts: rec.AllowedServiceAccounts,
			AllowedProjects: rec.AllowedProjects, AllowedZones: rec.AllowedZones, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
		}}, nil
	case models.MethodKubernetes:
		if config.Kubernetes == nil {
			return nil, errutil.NotFound("Kubernetes auth config missing for %s", resourceType)
		}
		rec := config.Kubernetes.Record()
		caCertificate := ""
		if len(rec.EncryptedKubernetesCaCertificate) > 0 {
			cipher, err := s.deps.OrgDataKeys.OrgCipher(ctx, orgID)
			if err != nil {
				return nil, err
			}
			decrypted, err := decryptOptional(cipher, rec.EncryptedKubernetesCaCertificate)
			if err != nil {
				return nil, err
			}
			caCertificate = deref(decrypted)
		}
		return &AuthMethodView{Method: models.MethodKubernetes, Kubernetes: &KubernetesView{
			ID: rec.ID, KubernetesHost: rec.KubernetesHost, TokenReviewMode: rec.TokenReviewMode,
			GatewayID: rec.GatewayV2ID, GatewayPoolID: rec.GatewayPoolID,
			AllowedNamespaces: rec.AllowedNamespaces, AllowedNames: rec.AllowedNames, AllowedAudience: rec.AllowedAudience,
			VerifyTLSCertificate: rec.VerifyTLSCertificate, CaCertificate: caCertificate,
			HasTokenReviewerJwt: config.Kubernetes.HasTokenReviewerJwt(), CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
		}}, nil
	case models.MethodToken:
		return &AuthMethodView{Method: models.MethodToken}, nil
	case models.MethodIdentity:
	}
	return nil, errutil.BadRequest("Unknown auth method \"%s\"", binding.Method())
}
