package models

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func kubernetesAuthWith(s *KubernetesSettings) *KubernetesAuth {
	return RestoreKubernetesAuth(&KubernetesAuthRecord{KubernetesSettings: *s})
}

func TestKubernetesReviewRefusal(t *testing.T) {
	t.Run("allows any service account when nothing is restricted", func(t *testing.T) {
		require.Nil(t, kubernetesAuthWith(&KubernetesSettings{}).ReviewRefusal("default", "app", nil))
	})

	t.Run("matches namespaces and names exactly or by glob", func(t *testing.T) {
		a := kubernetesAuthWith(&KubernetesSettings{AllowedNamespaces: "default, prod-*", AllowedNames: "app,worker-*"})
		require.Nil(t, a.ReviewRefusal("default", "app", nil))
		require.Nil(t, a.ReviewRefusal("prod-eu", "worker-1", nil))
		require.NotNil(t, a.ReviewRefusal("staging", "app", nil))
		require.NotNil(t, a.ReviewRefusal("default", "cron", nil))
	})

	t.Run("refuses the namespace before the name, then the audience", func(t *testing.T) {
		a := kubernetesAuthWith(&KubernetesSettings{AllowedNamespaces: "default", AllowedNames: "app", AllowedAudience: "infisical"})
		require.Equal(t, "Access denied: K8s namespace not allowed.", a.ReviewRefusal("other", "other", nil).Message)
		require.Equal(t, "Access denied: K8s name not allowed.", a.ReviewRefusal("default", "other", nil).Message)
		require.Equal(t, "Access denied: K8s audience not allowed.", a.ReviewRefusal("default", "app", []string{"else"}).Message)
		require.Nil(t, a.ReviewRefusal("default", "app", []string{"else", "infisical"}))
	})
}

func TestKubernetesAPIServerTarget(t *testing.T) {
	host := "https://kubernetes.example.com:6443"
	gotHost, port, ok := kubernetesAuthWith(&KubernetesSettings{KubernetesHost: &host}).APIServerTarget()
	require.True(t, ok)
	require.Equal(t, "kubernetes.example.com", gotHost)
	require.Equal(t, 6443, port)

	bare := "kubernetes.example.com"
	gotHost, port, ok = kubernetesAuthWith(&KubernetesSettings{KubernetesHost: &bare}).APIServerTarget()
	require.True(t, ok)
	require.Equal(t, "kubernetes.example.com", gotHost)
	require.Zero(t, port)

	_, _, ok = kubernetesAuthWith(&KubernetesSettings{}).APIServerTarget()
	require.False(t, ok)
}

func TestKubernetesUpdate(t *testing.T) {
	host, retired := "https://kubernetes.example.com", uuid.New()
	a := kubernetesAuthWith(&KubernetesSettings{
		KubernetesHost: &host, AllowedNamespaces: "default", EncryptedTokenReviewerJWT: []byte("jwt"), RetiredGatewayID: &retired,
	})

	names := "app"
	a.Update(&KubernetesChanges{AllowedNames: &names}, a.Policy())
	require.Equal(t, host, a.KubernetesHost(), "a setting left out is kept")
	require.Equal(t, "default", a.Record().AllowedNamespaces)
	require.Equal(t, "app", a.Record().AllowedNames)
	require.True(t, a.HasTokenReviewerJWT())
	require.True(t, a.IsPinnedToRetiredGateway())

	a.Update(&KubernetesChanges{
		SetKubernetesHost: true, ReviewerJWT: &KubernetesReviewerJWTChange{}, Gateway: &KubernetesGatewayChange{},
	}, a.Policy())
	require.Empty(t, a.KubernetesHost(), "a setting set to null is cleared")
	require.False(t, a.HasTokenReviewerJWT())
	require.False(t, a.IsPinnedToRetiredGateway(), "changing the gateway drops the retired pin")
}

func TestKubernetesPinnedToRetiredGateway(t *testing.T) {
	retired, current := uuid.New(), uuid.New()
	require.True(t, kubernetesAuthWith(&KubernetesSettings{RetiredGatewayID: &retired}).IsPinnedToRetiredGateway())
	require.False(t, kubernetesAuthWith(&KubernetesSettings{RetiredGatewayID: &retired, GatewayID: &current}).IsPinnedToRetiredGateway())
	require.False(t, kubernetesAuthWith(&KubernetesSettings{RetiredGatewayID: &retired, GatewayPoolID: &current}).IsPinnedToRetiredGateway())
	require.False(t, kubernetesAuthWith(&KubernetesSettings{}).IsPinnedToRetiredGateway())
}

func TestValidateKubernetesConnection(t *testing.T) {
	on, off := true, false
	messages := func(f KubernetesConnectionFields) []string {
		var got []string
		for _, issue := range ValidateKubernetesConnection(f) {
			got = append(got, issue.Path+": "+issue.Message)
		}
		return got
	}

	require.Equal(t, []string{"kubernetesHost: " + KubernetesHostRequiredMessage}, messages(KubernetesConnectionFields{}))
	require.Equal(t, []string{"gatewayId: " + KubernetesGatewayRequiredMessage}, messages(KubernetesConnectionFields{TokenReviewMode: KubernetesReviewGateway}))
	require.Empty(t, messages(KubernetesConnectionFields{KubernetesHost: "https://k8s.example.com"}))
	require.Empty(t, messages(KubernetesConnectionFields{TokenReviewMode: KubernetesReviewGateway, HasGatewayPool: true}))

	require.Equal(t, []string{"gatewayPoolId: " + KubernetesGatewayConflictMessage},
		messages(KubernetesConnectionFields{TokenReviewMode: KubernetesReviewGateway, HasGateway: true, HasGatewayPool: true}))
	require.Equal(t, []string{"caCert: " + KubernetesCACertRequiredMessage},
		messages(KubernetesConnectionFields{KubernetesHost: "h", VerifyTLSCertificate: &on}))
	require.Equal(t, []string{"verifyTlsCertificate: " + KubernetesTLSConflictMessage},
		messages(KubernetesConnectionFields{KubernetesHost: "h", CACert: "ca", VerifyTLSCertificate: &off}))
}

func TestKubernetesServiceAccount(t *testing.T) {
	namespace, name, ok := KubernetesServiceAccount("system:serviceaccount:default:app")
	require.True(t, ok)
	require.Equal(t, "default", namespace)
	require.Equal(t, "app", name)
	_, _, ok = KubernetesServiceAccount("system:node:worker")
	require.False(t, ok)
}
