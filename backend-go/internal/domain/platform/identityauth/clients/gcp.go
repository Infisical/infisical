package clients

import (
	"context"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	googleIssuer             = "https://accounts.google.com"
	googleSignonCertsURL     = "https://www.googleapis.com/oauth2/v1/certs"
	googleServiceAccountX509 = "https://www.googleapis.com/service_accounts/v1/metadata/x509/"
	maxGoogleCertsBytes      = 1 << 20
)

// A sanity check on `sub` before the certificate fetch; it covers every Google service account domain.
var gcpServiceAccountEmail = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*@[a-z0-9][a-z0-9.-]*\.gserviceaccount\.com$`)

// GCP verifies GCP Auth login tokens against Google's published signing certificates. The 401
// messages say what is wrong with the token; none of them carries the token.
type GCP struct {
	HTTP *http.Client
}

func (c *GCP) VerifyToken(ctx context.Context, authType models.GCPAuthType, audience, token string) (models.GCPCaller, error) {
	switch authType {
	case models.GCPAuthTypeGCE:
		return c.verifyIDToken(ctx, audience, token)
	case models.GCPAuthTypeIAM:
		return c.verifyServiceAccountJWT(ctx, audience, token)
	default:
		return models.GCPCaller{}, errutil.BadRequest("Invalid GCP Auth type")
	}
}

// certs fetches a Google endpoint that answers a JSON object of key ID to PEM certificate.
func (c *GCP) certs(ctx context.Context, endpoint string) (map[string]string, error) {
	fail := func(err error) (map[string]string, error) { //nolint:unparam // every caller returns its result directly
		return nil, errutil.InternalServer("Failed to fetch GCP signing certificates").WithErrf("clients.GCP.certs(%s): %w", endpoint, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, http.NoBody)
	if err != nil {
		return fail(err)
	}
	res, err := c.HTTP.Do(req)
	if err != nil {
		return fail(err)
	}
	defer res.Body.Close() //nolint:errcheck // nothing to do about a failed close
	if res.StatusCode != http.StatusOK {
		return fail(errors.New(res.Status))
	}
	var certs map[string]string
	if err := json.NewDecoder(io.LimitReader(res.Body, maxGoogleCertsBytes)).Decode(&certs); err != nil {
		return fail(err)
	}
	return certs, nil
}

func rsaKeyOfCertificate(certPEM string) (*rsa.PublicKey, error) {
	block, _ := pem.Decode([]byte(certPEM))
	if block == nil {
		return nil, errors.New("signing certificate is not PEM")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, err
	}
	key, ok := cert.PublicKey.(*rsa.PublicKey)
	if !ok {
		return nil, errors.New("signing certificate does not hold an RSA key")
	}
	return key, nil
}

func keyByID(certs map[string]string) jwt.Keyfunc {
	return func(t *jwt.Token) (any, error) {
		kid, _ := t.Header["kid"].(string) //nolint:errcheck // a missing or mistyped value reads as empty
		certPEM, ok := certs[kid]
		if !ok {
			return nil, errors.New("no certificate for the token's key id")
		}
		return rsaKeyOfCertificate(certPEM)
	}
}

type googleIDTokenClaims struct {
	jwt.RegisteredClaims
	Email  string `json:"email"`
	Google *struct {
		ComputeEngine *struct {
			ProjectID string `json:"project_id"`
			Zone      string `json:"zone"`
		} `json:"compute_engine"`
	} `json:"google"`
}

func (c *GCP) verifyIDToken(ctx context.Context, audience, token string) (models.GCPCaller, error) {
	certs, err := c.certs(ctx, googleSignonCertsURL)
	if err != nil {
		return models.GCPCaller{}, err
	}
	var claims googleIDTokenClaims
	_, err = jwt.ParseWithClaims(token, &claims, keyByID(certs),
		jwt.WithValidMethods([]string{"RS256"}), jwt.WithAudience(audience), jwt.WithIssuer(googleIssuer),
		jwt.WithExpirationRequired(), jwt.WithIssuedAt())
	if err != nil {
		return models.GCPCaller{}, errutil.Unauthorized("Invalid GCP ID token")
	}
	if claims.Email == "" {
		return models.GCPCaller{}, errutil.Unauthorized("GCP ID token is missing an email claim")
	}
	caller := models.GCPCaller{Email: claims.Email}
	if claims.Google != nil && claims.Google.ComputeEngine != nil {
		caller.ComputeEngine = &models.GCPComputeEngine{
			ProjectID: claims.Google.ComputeEngine.ProjectID, Zone: claims.Google.ComputeEngine.Zone,
		}
	}
	return caller, nil
}

func (c *GCP) verifyServiceAccountJWT(ctx context.Context, audience, token string) (models.GCPCaller, error) {
	invalid := func(message string) (models.GCPCaller, error) {
		return models.GCPCaller{}, errutil.Unauthorized("%s", message)
	}
	claims := jwt.MapClaims{}
	unverified, _, err := jwt.NewParser().ParseUnverified(token, claims)
	if err != nil {
		return invalid("Invalid GCP IAM token")
	}
	kid, _ := unverified.Header["kid"].(string) //nolint:errcheck // a missing or mistyped value reads as empty
	if kid == "" {
		return invalid("Invalid GCP IAM token")
	}
	sub, _ := claims["sub"].(string) //nolint:errcheck // a missing or mistyped value reads as empty
	if !gcpServiceAccountEmail.MatchString(sub) {
		return invalid("Invalid service account identifier")
	}
	// The keys are the service account's own: only its holder can have signed the token.
	certs, err := c.certs(ctx, googleServiceAccountX509+url.PathEscape(sub))
	if err != nil {
		return models.GCPCaller{}, err
	}
	if _, ok := certs[kid]; !ok {
		return invalid("No matching signing key found for the GCP IAM token")
	}
	if _, err := jwt.Parse(token, keyByID(certs), jwt.WithValidMethods([]string{"RS256"})); err != nil {
		return invalid("Invalid GCP IAM token signature")
	}
	if aud, _ := claims["aud"].(string); aud != audience { //nolint:errcheck // a missing or mistyped value reads as empty
		return invalid("Invalid audience in GCP IAM Token")
	}
	return models.GCPCaller{Email: sub}, nil
}
