package models

import "testing"

func jwtAuthWith(s *JWTSettings) *JWTAuth {
	s.ConfigurationType = string(JWTConfigurationStatic)
	if s.BoundClaims == nil {
		s.BoundClaims = map[string]string{}
	}
	return RestoreJWTAuth(&JWTAuthRecord{JWTSettings: *s})
}

func TestJWTAuthClaimsRefusal(t *testing.T) {
	cases := []struct {
		name      string
		settings  JWTSettings
		claims    map[string]any
		forbidden bool
		reason    string
		message   string
	}{
		{name: "a Kubernetes ServiceAccount token whose aud is an array", settings: JWTSettings{BoundAudiences: "infisical"},
			claims: map[string]any{"aud": list{"https://kubernetes.default.svc", "infisical"}}},
		{name: "an array aud with no allowed entry", settings: JWTSettings{BoundAudiences: "infisical"},
			claims: map[string]any{"aud": list{"api", "vault"}}, reason: "audience_not_allowed", message: "Access denied: token audience not allowed"},
		{name: "one of several allowed audiences", settings: JWTSettings{BoundAudiences: "vault, infisical"}, claims: map[string]any{"aud": "infisical"}},
		{name: "no audience", settings: JWTSettings{BoundAudiences: "infisical"},
			claims: map[string]any{}, reason: "missing_audience", message: "Access denied: token has no audience field"},
		{name: "an array sub", settings: JWTSettings{BoundSubject: "allowed"},
			claims: map[string]any{"sub": list{"allowed", "other"}}, forbidden: true, message: "Access denied: subject not allowed"},
		{name: "no subject", settings: JWTSettings{BoundSubject: "allowed"},
			claims: map[string]any{"sub": ""}, reason: "missing_subject", message: "Access denied: token has no subject field"},
		{name: "another issuer", settings: JWTSettings{BoundIssuer: "https://issuer"},
			claims: map[string]any{"iss": "https://other"}, forbidden: true, message: "Access denied: issuer mismatch"},
		{name: "the issuer is checked before the subject", settings: JWTSettings{BoundIssuer: "https://issuer", BoundSubject: "allowed"},
			claims: map[string]any{"iss": "https://other"}, forbidden: true, message: "Access denied: issuer mismatch"},
		{name: "the subject is checked before the audience", settings: JWTSettings{BoundSubject: "allowed", BoundAudiences: "infisical"},
			claims: map[string]any{"sub": "other"}, forbidden: true, message: "Access denied: subject not allowed"},
		{name: "an entry of an array claim", settings: JWTSettings{BoundClaims: map[string]string{"groups": "devs"}},
			claims: map[string]any{"groups": list{"ops", "devs"}}},
		{name: "an array claim without the entry", settings: JWTSettings{BoundClaims: map[string]string{"groups": "devs"}},
			claims: map[string]any{"groups": list{"ops"}}, reason: "claim_mismatch", message: "Access denied: claim mismatch for field groups"},
		{name: "a false claim is a value", settings: JWTSettings{BoundClaims: map[string]string{"admin": "false"}}, claims: map[string]any{"admin": false}},
		{name: "a false claim against a word", settings: JWTSettings{BoundClaims: map[string]string{"admin": "infisical"}},
			claims: map[string]any{"admin": false}, reason: "claim_mismatch", message: "Access denied: claim mismatch for field admin"},
		{name: "an absent claim", settings: JWTSettings{BoundClaims: map[string]string{"groups": "devs"}},
			claims: map[string]any{"sub": "x"}, reason: "missing_claim", message: "Access denied: token has no groups field"},
		{name: "a nested claim", settings: JWTSettings{BoundClaims: map[string]string{"kubernetes.namespace": "prod-*"}},
			claims: map[string]any{"kubernetes": map[string]any{"namespace": "prod-eu"}}},
		{name: "nothing bound", claims: map[string]any{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			refusal := jwtAuthWith(&tc.settings).ClaimsRefusal(tc.claims)
			if tc.message == "" {
				if refusal != nil {
					t.Fatalf("refused: %+v", refusal)
				}
				return
			}
			if refusal == nil || refusal.Forbidden != tc.forbidden || refusal.ReasonCode != tc.reason || refusal.Message != tc.message {
				t.Fatalf("refusal = %+v", refusal)
			}
		})
	}
}

func TestJWTAuthUpdateKeepsOmittedSettings(t *testing.T) {
	a := RestoreJWTAuth(&JWTAuthRecord{JWTSettings: JWTSettings{
		ConfigurationType: string(JWTConfigurationJWKS), JWKSURL: "https://issuer/jwks", EncryptedJWKSCACert: []byte("ca"),
		EncryptedPublicKeys: []byte("keys"), BoundIssuer: "https://issuer", BoundClaims: map[string]string{"repo": "a"},
	}})
	subject := "svc"
	a.Update(&JWTChanges{BoundSubject: &subject, EncryptedPublicKeys: []byte("rotated")}, a.Policy())
	got := a.Record()
	if got.BoundSubject != "svc" || string(got.EncryptedPublicKeys) != "rotated" || string(got.EncryptedJWKSCACert) != "ca" ||
		got.JWKSURL != "https://issuer/jwks" || got.BoundIssuer != "https://issuer" || got.BoundClaims["repo"] != "a" || !a.IsJWKS() {
		t.Fatalf("record = %+v", got.JWTSettings)
	}
}
