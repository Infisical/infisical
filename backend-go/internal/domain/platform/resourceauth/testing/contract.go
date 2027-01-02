package resourceauthtest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
	"github.com/infisical/api/internal/domain/platform/resourceauth/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Stores is the set of stores under test.
type Stores struct {
	Bindings         store.Bindings
	EnrollmentTokens store.EnrollmentTokens
	IdentityNames    store.IdentityNames
}

// Fixtures creates the rows of other domains the contract needs.
type Fixtures struct {
	// NewResource creates a relay and returns it with the org that owns it.
	NewResource func(t *testing.T) (resource models.ResourceRef, orgID string)
	// NewGateway and NewGatewayPool return the id of a new gateway or pool a Kubernetes review can be proxied through.
	NewGateway     func(t *testing.T) string
	NewGatewayPool func(t *testing.T) string
	// NewIdentity creates a machine identity with the name and returns its id.
	NewIdentity func(t *testing.T, name string) string
}

// RunStoreContract is the behavior every Bindings, EnrollmentTokens and IdentityNames store must have.
func RunStoreContract(t *testing.T, stores Stores, fx Fixtures) {
	t.Helper()
	bindings, tokens := stores.Bindings, stores.EnrollmentTokens
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)

	bind := func(t *testing.T, method models.MethodType, config models.MethodConfig) (*models.Binding, string) {
		t.Helper()
		resource, orgID := fx.NewResource(t)
		binding, err := models.NewBinding(resource, method, config, now)
		if err != nil {
			t.Fatalf("NewBinding: %v", err)
		}
		if err := bindings.Insert(t.Context(), binding); err != nil {
			t.Fatalf("Insert: %v", err)
		}
		return binding, orgID
	}
	find := func(t *testing.T, resource models.ResourceRef) *models.Binding {
		t.Helper()
		got, err := bindings.FindByResource(t.Context(), resource, pgtx.Primary)
		if err != nil || got == nil {
			t.Fatalf("FindByResource(%+v) = %v, %v", resource, got, err)
		}
		return got
	}
	issue := func(t *testing.T, binding *models.Binding, orgID string) (*models.EnrollmentToken, string) {
		t.Helper()
		token, plain, err := models.IssueEnrollmentToken(orgID, binding.ID(), binding.Resource().Type, now)
		if err != nil {
			t.Fatalf("IssueEnrollmentToken: %v", err)
		}
		if err := tokens.Insert(t.Context(), token); err != nil {
			t.Fatalf("Insert: %v", err)
		}
		return token, plain
	}
	kubernetesConfig := func(t *testing.T, rec models.KubernetesConfigRecord) models.MethodConfig {
		t.Helper()
		config, err := models.NewKubernetesConfig(&rec)
		if err != nil {
			t.Fatalf("NewKubernetesConfig: %v", err)
		}
		return models.MethodConfig{Kubernetes: config}
	}

	t.Run("a token binding is found by its resource and by id, with no config", func(t *testing.T) {
		want, _ := bind(t, models.MethodToken, models.MethodConfig{})
		got := find(t, want.Resource())
		if got.ID() != want.ID() || got.Method() != models.MethodToken || got.Resource() != want.Resource() || got.Config() != (models.MethodConfig{}) {
			t.Fatalf("got %+v, want %+v", got.Record(), want.Record())
		}
		byID, err := bindings.FindByID(t.Context(), want.ID(), pgtx.Primary)
		if err != nil || byID == nil || byID.Resource() != want.Resource() {
			t.Fatalf("FindByID = %+v, %v", byID, err)
		}
	})

	t.Run("an unbound or malformed resource has no binding", func(t *testing.T) {
		for _, ref := range []models.ResourceRef{
			{Type: models.ResourceRelay, ID: uuid.NewString()},
			{Type: models.ResourceGateway, ID: "not-a-uuid"},
		} {
			if got, err := bindings.FindByResource(t.Context(), ref, pgtx.Primary); err != nil || got != nil {
				t.Fatalf("FindByResource(%+v) = %+v, %v; want nil, nil", ref, got, err)
			}
		}
		for _, id := range []string{uuid.NewString(), "not-a-uuid"} {
			if got, err := bindings.FindByID(t.Context(), id, pgtx.Primary); err != nil || got != nil {
				t.Fatalf("FindByID(%s) = %+v, %v; want nil, nil", id, got, err)
			}
		}
	})

	t.Run("an AWS binding round-trips its config with a stored id", func(t *testing.T) {
		want, _ := bind(t, models.MethodAws, models.MethodConfig{Aws: models.NewAwsConfig("arn:aws:iam::123456789012:role/*", "123456789012")})
		config := find(t, want.Resource()).Config().Aws
		if config == nil || config.ID() == "" || config.AllowedPrincipalArns() != "arn:aws:iam::123456789012:role/*" || config.AllowedAccountIDs() != "123456789012" {
			t.Fatalf("aws config = %+v", config)
		}
		if rec := config.Record(); rec.CreatedAt.IsZero() || rec.UpdatedAt.IsZero() {
			t.Fatalf("config timestamps not stored: %+v", rec)
		}
	})

	t.Run("a GCP binding round-trips its config", func(t *testing.T) {
		gcp, err := models.NewGcpConfig(models.GcpAuthIam, "sa@p.iam.gserviceaccount.com", "my-project", "us-central1-a")
		if err != nil {
			t.Fatalf("NewGcpConfig: %v", err)
		}
		want, _ := bind(t, models.MethodGcp, models.MethodConfig{Gcp: gcp})
		config := find(t, want.Resource()).Config().Gcp
		if config == nil || config.ID() == "" || config.Type() != models.GcpAuthIam || config.AllowedServiceAccounts() != "sa@p.iam.gserviceaccount.com" ||
			config.AllowedProjects() != "my-project" || config.AllowedZones() != "us-central1-a" {
			t.Fatalf("gcp config = %+v", config)
		}
	})

	t.Run("a Kubernetes binding round-trips its config, absent values included", func(t *testing.T) {
		want, _ := bind(t, models.MethodKubernetes, kubernetesConfig(t, models.KubernetesConfigRecord{
			KubernetesHost: "https://k8s.example.com:6443", TokenReviewMode: models.TokenReviewModeAPI,
			AllowedNamespaces: "default", AllowedNames: "gw-*", AllowedAudience: "infisical", VerifyTLSCertificate: true,
			EncryptedKubernetesCaCertificate: []byte("ca"), EncryptedKubernetesTokenReviewerJwt: []byte("jwt"),
		}))
		config := find(t, want.Resource()).Config().Kubernetes
		if config == nil {
			t.Fatal("no kubernetes config")
		}
		rec := config.Record()
		if rec.ID == "" || rec.KubernetesHost != "https://k8s.example.com:6443" || rec.TokenReviewMode != models.TokenReviewModeAPI ||
			rec.GatewayV2ID != "" || rec.GatewayPoolID != "" || rec.AllowedNamespaces != "default" || rec.AllowedNames != "gw-*" ||
			rec.AllowedAudience != "infisical" || !rec.VerifyTLSCertificate ||
			string(rec.EncryptedKubernetesCaCertificate) != "ca" || string(rec.EncryptedKubernetesTokenReviewerJwt) != "jwt" {
			t.Fatalf("kubernetes config = %+v", rec)
		}

		bare, _ := bind(t, models.MethodKubernetes, kubernetesConfig(t, models.KubernetesConfigRecord{TokenReviewMode: models.TokenReviewModeGateway, GatewayV2ID: fx.NewGateway(t)}))
		rec = find(t, bare.Resource()).Config().Kubernetes.Record()
		if rec.KubernetesHost != "" || rec.EncryptedKubernetesCaCertificate != nil || rec.EncryptedKubernetesTokenReviewerJwt != nil || rec.VerifyTLSCertificate || rec.GatewayV2ID == "" {
			t.Fatalf("bare kubernetes config = %+v", rec)
		}
	})

	t.Run("saving over the same method keeps the config row", func(t *testing.T) {
		binding, _ := bind(t, models.MethodAws, models.MethodConfig{Aws: models.NewAwsConfig("", "111111111111")})
		stored := find(t, binding.Resource())
		before := stored.Config().Aws.ID()
		if err := stored.ChangeMethod(models.MethodAws, models.MethodConfig{Aws: models.NewAwsConfig("", "222222222222")}, now.Add(time.Minute)); err != nil {
			t.Fatalf("ChangeMethod: %v", err)
		}
		if err := bindings.Save(t.Context(), stored); err != nil {
			t.Fatalf("Save: %v", err)
		}
		after := find(t, binding.Resource())
		if after.Config().Aws.ID() != before || after.Config().Aws.AllowedAccountIDs() != "222222222222" || after.ID() != binding.ID() {
			t.Fatalf("after save: %+v (config id before %s)", after.Config().Aws.Record(), before)
		}
	})

	t.Run("switching method replaces the config", func(t *testing.T) {
		binding, _ := bind(t, models.MethodAws, models.MethodConfig{Aws: models.NewAwsConfig("", "111111111111")})
		stored := find(t, binding.Resource())
		gcp, err := models.NewGcpConfig(models.GcpAuthGce, "sa@p.iam.gserviceaccount.com", "", "")
		if err != nil {
			t.Fatalf("NewGcpConfig: %v", err)
		}
		if err := stored.ChangeMethod(models.MethodGcp, models.MethodConfig{Gcp: gcp}, now); err != nil {
			t.Fatalf("ChangeMethod: %v", err)
		}
		if err := bindings.Save(t.Context(), stored); err != nil {
			t.Fatalf("Save: %v", err)
		}
		after := find(t, binding.Resource())
		if after.Method() != models.MethodGcp || after.Config().Aws != nil || after.Config().Gcp == nil {
			t.Fatalf("after switch to gcp: %+v", after.Record())
		}
		previousGcpID := after.Config().Gcp.ID()

		if err := after.ChangeMethod(models.MethodToken, models.MethodConfig{}, now); err != nil {
			t.Fatalf("ChangeMethod: %v", err)
		}
		if err := bindings.Save(t.Context(), after); err != nil {
			t.Fatalf("Save: %v", err)
		}
		token := find(t, binding.Resource())
		if token.Method() != models.MethodToken || token.Config() != (models.MethodConfig{}) {
			t.Fatalf("after switch to token: %+v", token.Record())
		}
		// Back to GCP: the earlier GCP row must be gone, so this one gets a new id.
		if err := token.ChangeMethod(models.MethodGcp, models.MethodConfig{Gcp: gcp}, now); err != nil {
			t.Fatalf("ChangeMethod: %v", err)
		}
		if err := bindings.Save(t.Context(), token); err != nil {
			t.Fatalf("Save: %v", err)
		}
		if got := find(t, binding.Resource()).Config().Gcp; got == nil || got.ID() == previousGcpID {
			t.Fatalf("gcp config row survived the switch to token: %+v", got)
		}
	})

	t.Run("Kubernetes reviewers are listed by gateway or by pool", func(t *testing.T) {
		gatewayID, poolID := fx.NewGateway(t), fx.NewGatewayPool(t)
		viaGateway, _ := bind(t, models.MethodKubernetes, kubernetesConfig(t, models.KubernetesConfigRecord{TokenReviewMode: models.TokenReviewModeGateway, GatewayV2ID: gatewayID}))
		viaPool, _ := bind(t, models.MethodKubernetes, kubernetesConfig(t, models.KubernetesConfigRecord{TokenReviewMode: models.TokenReviewModeAPI, KubernetesHost: "https://k8s.example.com", GatewayPoolID: poolID}))
		bind(t, models.MethodKubernetes, kubernetesConfig(t, models.KubernetesConfigRecord{TokenReviewMode: models.TokenReviewModeAPI, KubernetesHost: "https://k8s.example.com"}))

		got, err := bindings.ListKubernetesReviewers(t.Context(), store.KubernetesReviewer{GatewayID: gatewayID})
		if err != nil || len(got) != 1 || got[0].Resource() != viaGateway.Resource() || got[0].Config().Kubernetes == nil {
			t.Fatalf("by gateway = %+v, %v", got, err)
		}
		got, err = bindings.ListKubernetesReviewers(t.Context(), store.KubernetesReviewer{GatewayPoolID: poolID})
		if err != nil || len(got) != 1 || got[0].Resource() != viaPool.Resource() {
			t.Fatalf("by pool = %+v, %v", got, err)
		}
		for _, through := range []store.KubernetesReviewer{{GatewayID: uuid.NewString()}, {GatewayID: "nope"}, {GatewayPoolID: "nope"}} {
			if got, err := bindings.ListKubernetesReviewers(t.Context(), through); err != nil || len(got) != 0 {
				t.Fatalf("ListKubernetesReviewers(%+v) = %+v, %v; want none", through, got, err)
			}
		}
	})

	t.Run("an identity's name is found by id", func(t *testing.T) {
		id := fx.NewIdentity(t, "legacy-gateway-identity")
		if name, err := stores.IdentityNames.FindName(t.Context(), id); err != nil || name == nil || *name != "legacy-gateway-identity" {
			t.Fatalf("FindName = %v, %v", name, err)
		}
		for _, missing := range []string{uuid.NewString(), "nope"} {
			if name, err := stores.IdentityNames.FindName(t.Context(), missing); err != nil || name != nil {
				t.Fatalf("FindName(%s) = %v, %v; want nil", missing, name, err)
			}
		}
	})

	t.Run("a token is found by the hash of its secret", func(t *testing.T) {
		binding, orgID := bind(t, models.MethodToken, models.MethodConfig{})
		token, plain := issue(t, binding, orgID)
		got, err := tokens.FindByHash(t.Context(), models.HashEnrollmentToken(plain))
		if err != nil || got == nil {
			t.Fatalf("FindByHash: %v, %v", got, err)
		}
		want, rec := token.Record(), got.Record()
		if rec.ID != want.ID || rec.OrgID != orgID || rec.BindingID != binding.ID() || rec.TTL != 3600 || !rec.ExpiresAt.Equal(want.ExpiresAt) || !rec.CreatedAt.Equal(now) {
			t.Fatalf("got %+v, want %+v", rec, want)
		}
		if miss, err := tokens.FindByHash(t.Context(), models.HashEnrollmentToken("gwe_unknown")); err != nil || miss != nil {
			t.Fatalf("unknown hash: %+v, %v", miss, err)
		}
	})

	t.Run("a token is consumed once", func(t *testing.T) {
		binding, orgID := bind(t, models.MethodToken, models.MethodConfig{})
		token, _ := issue(t, binding, orgID)
		if pending, err := tokens.HasPending(t.Context(), binding.ID()); err != nil || !pending {
			t.Fatalf("HasPending = %v, %v; want true", pending, err)
		}
		if deleted, err := tokens.DeleteByID(t.Context(), token.ID()); err != nil || !deleted {
			t.Fatalf("first DeleteByID = %v, %v; want true", deleted, err)
		}
		if deleted, err := tokens.DeleteByID(t.Context(), token.ID()); err != nil || deleted {
			t.Fatalf("second DeleteByID = %v, %v; want false", deleted, err)
		}
		if pending, err := tokens.HasPending(t.Context(), binding.ID()); err != nil || pending {
			t.Fatalf("HasPending = %v, %v; want false", pending, err)
		}
	})

	t.Run("deleting for a binding leaves other bindings' tokens", func(t *testing.T) {
		binding, orgID := bind(t, models.MethodToken, models.MethodConfig{})
		other, otherOrg := bind(t, models.MethodToken, models.MethodConfig{})
		issue(t, binding, orgID)
		issue(t, other, otherOrg)
		if n, err := tokens.DeleteForBinding(t.Context(), binding.ID()); err != nil || n != 1 {
			t.Fatalf("DeleteForBinding = %d, %v; want 1", n, err)
		}
		if pending, err := tokens.HasPending(t.Context(), other.ID()); err != nil || !pending {
			t.Fatalf("the other binding lost its token: %v, %v", pending, err)
		}
	})

	t.Run("malformed ids match nothing", func(t *testing.T) {
		if pending, err := tokens.HasPending(t.Context(), "nope"); err != nil || pending {
			t.Fatalf("HasPending = %v, %v", pending, err)
		}
		if deleted, err := tokens.DeleteByID(t.Context(), "nope"); err != nil || deleted {
			t.Fatalf("DeleteByID = %v, %v", deleted, err)
		}
		if n, err := tokens.DeleteForBinding(t.Context(), "nope"); err != nil || n != 0 {
			t.Fatalf("DeleteForBinding = %d, %v", n, err)
		}
	})
}
