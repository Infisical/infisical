package models

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/picomatch"
)

// The values of identity_spiffe_auths.configurationType, which are also the API's profile names.
const (
	SPIFFEProfileStatic         = "static"
	SPIFFEProfileHTTPSWebBundle = "https_web_bundle"
)

const (
	// DefaultSPIFFEBundleRefreshHintSeconds is what a new remote config stores for a hint of 0.
	DefaultSPIFFEBundleRefreshHintSeconds = 300
	// A stored hint of 0 keeps a fetched bundle for an hour.
	spiffeCacheFallbackSeconds = 3600
)

// SPIFFESettings is what SPIFFE Auth stores beside the access token policy. The encrypted columns
// are under the organization's data key.
type SPIFFESettings struct {
	TrustDomain string
	// AllowedSPIFFEIDs is a comma separated list of globs.
	AllowedSPIFFEIDs string
	// AllowedAudiences is comma separated.
	AllowedAudiences  string
	ConfigurationType string
	// EncryptedCABundleJWKS is the static profile's bundle.
	EncryptedCABundleJWKS         []byte
	BundleEndpointURL             *string
	EncryptedBundleEndpointCACert []byte
	// EncryptedCachedBundleJWKS is the remote bundle as last fetched.
	EncryptedCachedBundleJWKS   []byte
	CachedBundleLastRefreshedAt *time.Time
	BundleRefreshHintSeconds    int
}

type SPIFFEAuthRecord struct {
	mi.AuthMethodRecord
	SPIFFESettings
}

// SPIFFEAuth is an identity's SPIFFE Auth config: the trust bundle its JWT-SVIDs are verified
// against and which SPIFFE IDs may log in.
type SPIFFEAuth struct {
	rec SPIFFEAuthRecord
}

func NewSPIFFEAuth(identityID uuid.UUID, policy mi.AccessTokenPolicy, s *SPIFFESettings, now time.Time) *SPIFFEAuth {
	s.EncryptedCachedBundleJWKS, s.CachedBundleLastRefreshedAt = nil, nil
	return &SPIFFEAuth{rec: SPIFFEAuthRecord{AuthMethodRecord: newBase(identityID, policy, now), SPIFFESettings: *s}}
}

func RestoreSPIFFEAuth(rec *SPIFFEAuthRecord) *SPIFFEAuth { return &SPIFFEAuth{rec: *rec} }

func (a *SPIFFEAuth) Record() SPIFFEAuthRecord     { return a.rec }
func (a *SPIFFEAuth) ID() uuid.UUID                { return a.rec.ID }
func (a *SPIFFEAuth) IdentityID() uuid.UUID        { return a.rec.IdentityID }
func (a *SPIFFEAuth) Policy() mi.AccessTokenPolicy { return mi.RestoreAccessTokenPolicy(a.rec.Policy) }
func (a *SPIFFEAuth) IsStatic() bool               { return a.rec.ConfigurationType == SPIFFEProfileStatic }

func (a *SPIFFEAuth) AllowedAudiences() []string { return commaSeparated(a.rec.AllowedAudiences) }

func commaSeparated(list string) []string {
	entries := []string{}
	for _, entry := range strings.Split(list, ",") {
		if entry = strings.TrimSpace(entry); entry != "" {
			entries = append(entries, entry)
		}
	}
	return entries
}

// IsCachedBundleFresh reports whether the remote bundle last fetched is younger than its refresh hint.
func (a *SPIFFEAuth) IsCachedBundleFresh(now time.Time) bool {
	if len(a.rec.EncryptedCachedBundleJWKS) == 0 || a.rec.CachedBundleLastRefreshedAt == nil {
		return false
	}
	hint := a.rec.BundleRefreshHintSeconds
	if hint == 0 {
		hint = spiffeCacheFallbackSeconds
	}
	return now.Sub(*a.rec.CachedBundleLastRefreshedAt) < time.Duration(hint)*time.Second
}

var spiffeIDPattern = regexp.MustCompile(`^spiffe://([^/]+)(/.*)?`)

// AllowsSVID reports whether a verified JWT-SVID's subject is a SPIFFE ID in the trust domain
// that matches an allowed pattern.
func (a *SPIFFEAuth) AllowsSVID(claims map[string]any) bool {
	subject, _ := claims["sub"].(string) //nolint:errcheck // a missing or mistyped value reads as empty
	match := spiffeIDPattern.FindStringSubmatch(subject)
	if len(match) < 2 || match[1] != a.rec.TrustDomain {
		return false
	}
	return slices.ContainsFunc(commaSeparated(a.rec.AllowedSPIFFEIDs), func(pattern string) bool {
		return picomatch.IsMatch(subject, pattern)
	})
}

// SPIFFETrustBundleChange replaces the trust bundle as a whole: the columns of the other profile
// are cleared. The fetched bundle of a remote profile is kept until the next refresh.
type SPIFFETrustBundleChange struct {
	ConfigurationType             string
	EncryptedCABundleJWKS         []byte
	BundleEndpointURL             *string
	EncryptedBundleEndpointCACert []byte
	// BundleRefreshHintSeconds nil keeps the stored hint.
	BundleRefreshHintSeconds *int
}

// SPIFFEChanges is a partial update: a nil field keeps its value.
type SPIFFEChanges struct {
	TrustDomain      *string
	AllowedSPIFFEIDs *string
	AllowedAudiences *string
	TrustBundle      *SPIFFETrustBundleChange
}

func (a *SPIFFEAuth) Update(c SPIFFEChanges, policy mi.AccessTokenPolicy) {
	a.rec.Policy = policy.Record()
	if c.TrustDomain != nil {
		a.rec.TrustDomain = *c.TrustDomain
	}
	if c.AllowedSPIFFEIDs != nil {
		a.rec.AllowedSPIFFEIDs = *c.AllowedSPIFFEIDs
	}
	if c.AllowedAudiences != nil {
		a.rec.AllowedAudiences = *c.AllowedAudiences
	}
	if bundle := c.TrustBundle; bundle != nil {
		a.rec.ConfigurationType = bundle.ConfigurationType
		a.rec.EncryptedCABundleJWKS = bundle.EncryptedCABundleJWKS
		a.rec.BundleEndpointURL = bundle.BundleEndpointURL
		a.rec.EncryptedBundleEndpointCACert = bundle.EncryptedBundleEndpointCACert
		if bundle.BundleRefreshHintSeconds != nil {
			a.rec.BundleRefreshHintSeconds = *bundle.BundleRefreshHintSeconds
		}
	}
}

// spiffeAuthority is one JWT-SVID signing key of a trust bundle.
type spiffeAuthority struct {
	KeyType   string `json:"kty"`
	Use       string `json:"use"`
	KeyID     string `json:"kid"`
	Algorithm string `json:"alg"`
	N         string `json:"n"`
	E         string `json:"e"`
	Curve     string `json:"crv"`
	X         string `json:"x"`
	Y         string `json:"y"`
}

// SPIFFEBundle is the JWT-SVID signing keys of a trust bundle.
type SPIFFEBundle struct {
	authorities []spiffeAuthority
}

// ParseSPIFFEBundle reads a trust bundle (`spire-server bundle show -format spiffe`, a bundle
// endpoint): a JWKS whose keys carry the SVID type in "use". Keys with "use" "jwt-svid" are the
// JWT-SVID authorities; "sig" and no "use" are kept so a plain RFC 7517 JWKS works too.
func ParseSPIFFEBundle(bundleJSON string) (*SPIFFEBundle, error) {
	var document any
	if json.Unmarshal([]byte(bundleJSON), &document) != nil {
		return nil, errutil.BadRequest("The SPIFFE trust bundle is not valid JSON")
	}
	object, _ := document.(map[string]any) //nolint:errcheck // a missing or mistyped value reads as empty
	keys, isArray := object["keys"].([]any)
	if !isArray {
		return nil, errutil.BadRequest(`The SPIFFE trust bundle must be a JSON object with a "keys" array`)
	}
	bundle := &SPIFFEBundle{}
	for _, key := range keys {
		fields, isObject := key.(map[string]any)
		if !isObject {
			continue
		}
		if use, present := fields["use"]; present && use != "jwt-svid" && use != "sig" {
			continue
		}
		var authority spiffeAuthority
		raw, _ := json.Marshal(stringFields(fields)) //nolint:errcheck // a map of strings always marshals
		_ = json.Unmarshal(raw, &authority)          //nolint:errcheck // fields of another type stay empty
		bundle.authorities = append(bundle.authorities, authority)
	}
	if len(bundle.authorities) == 0 {
		return nil, errutil.BadRequest("The SPIFFE trust bundle contains no JWT-SVID signing keys. Expected at least one key with \"use\": \"jwt-svid\", as output by `spire-server bundle show -format spiffe`.")
	}
	return bundle, nil
}

func stringFields(fields map[string]any) map[string]string {
	out := map[string]string{}
	for name, value := range fields {
		if text, ok := value.(string); ok {
			out[name] = text
		}
	}
	return out
}

func (k *spiffeAuthority) publicKey() crypto.PublicKey {
	number := func(value string) *big.Int {
		raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(value, "="))
		if err != nil || len(raw) == 0 {
			return nil
		}
		return new(big.Int).SetBytes(raw)
	}
	switch k.KeyType {
	case "RSA":
		n, e := number(k.N), number(k.E)
		if n == nil || e == nil || !e.IsInt64() {
			return nil
		}
		return &rsa.PublicKey{N: n, E: int(e.Int64())}
	case "EC":
		curves := map[string]elliptic.Curve{"P-256": elliptic.P256(), "P-384": elliptic.P384(), "P-521": elliptic.P521()}
		curve, x, y := curves[k.Curve], number(k.X), number(k.Y)
		if curve == nil || x == nil || y == nil {
			return nil
		}
		return &ecdsa.PublicKey{Curve: curve, X: x, Y: y}
	}
	return nil
}

// Only FIPS approved signing algorithms: each names the key type, and for EC the curve, it needs.
var spiffeAlgorithms = map[string]struct{ keyType, curve string }{
	"RS256": {"RSA", ""}, "RS384": {"RSA", ""}, "RS512": {"RSA", ""},
	"PS256": {"RSA", ""}, "PS384": {"RSA", ""}, "PS512": {"RSA", ""},
	"ES256": {"EC", "P-256"}, "ES384": {"EC", "P-384"}, "ES512": {"EC", "P-521"},
}

// The reasons a JWT-SVID is refused, as the login answers them.
const (
	SVIDExpired           = "JWT-SVID has expired"
	SVIDSignatureInvalid  = "JWT-SVID signature verification failed"
	SVIDAudienceInvalid   = "JWT-SVID audience validation failed"
	SVIDNoMatchingKey     = "No key in the SPIFFE trust bundle matches the JWT-SVID signing key"
	SVIDVerificationError = "JWT-SVID verification failed"
)

// VerifySVID returns a JWT-SVID's claims, or the reason the bundle does not verify it. The token
// must be signed by one of the bundle's keys, name an allowed audience and be inside its validity
// window.
func (b *SPIFFEBundle) VerifySVID(token string, allowedAudiences []string, now time.Time) (claims map[string]any, failure string) {
	parser := jwt.NewParser(jwt.WithoutClaimsValidation())
	unverified, _, err := parser.ParseUnverified(token, jwt.MapClaims{})
	if err != nil {
		return nil, SVIDVerificationError
	}
	algorithm, _ := unverified.Header["alg"].(string) //nolint:errcheck // a missing or mistyped value reads as empty
	needs, approved := spiffeAlgorithms[algorithm]
	if !approved {
		return nil, SVIDVerificationError
	}
	keyID, hasKeyID := unverified.Header["kid"].(string)
	var candidates []spiffeAuthority
	for i := range b.authorities {
		authority := &b.authorities[i]
		switch {
		case authority.KeyType != needs.keyType,
			hasKeyID && authority.KeyID != keyID,
			authority.Algorithm != "" && authority.Algorithm != algorithm,
			needs.curve != "" && authority.Curve != needs.curve:
			continue
		}
		candidates = append(candidates, *authority)
	}
	if len(candidates) == 0 {
		return nil, SVIDNoMatchingKey
	}
	// A token without a key ID that several keys could have signed is not tried against each.
	if len(candidates) > 1 {
		return nil, SVIDVerificationError
	}
	key := candidates[0].publicKey()
	if key == nil {
		return nil, SVIDVerificationError
	}
	verified := jwt.MapClaims{}
	if _, err := parser.ParseWithClaims(token, verified, func(*jwt.Token) (any, error) { return key, nil }); err != nil {
		return nil, SVIDSignatureInvalid
	}

	if !namesAudience(verified["aud"], allowedAudiences) {
		return nil, SVIDAudienceInvalid
	}
	if notBefore, present := verified["nbf"]; present {
		seconds, isNumber := notBefore.(float64)
		if !isNumber || seconds > float64(now.Unix()) {
			return nil, SVIDAudienceInvalid
		}
	}
	if expiry, present := verified["exp"]; present {
		seconds, isNumber := expiry.(float64)
		if !isNumber {
			return nil, SVIDAudienceInvalid
		}
		if seconds <= float64(now.Unix()) {
			return nil, SVIDExpired
		}
	}
	return verified, ""
}

func namesAudience(claim any, allowed []string) bool {
	switch audience := claim.(type) {
	case string:
		return slices.Contains(allowed, audience)
	case []any:
		return slices.ContainsFunc(audience, func(entry any) bool {
			text, isString := entry.(string)
			return isString && slices.Contains(allowed, text)
		})
	}
	return false
}
