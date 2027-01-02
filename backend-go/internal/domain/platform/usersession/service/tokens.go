package service

import (
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	tokenTypeAccess  = "accessToken"
	tokenTypeRefresh = "refreshToken"
)

// TokenClaims is what a session's access and refresh tokens say about it, apart from the version.
type TokenClaims struct {
	AuthMethod        string
	UserID            string
	TokenVersionID    string
	OrganizationID    string
	SubOrganizationID string
	IssuingRootOrgID  string
	IsMfaVerified     bool
	MfaMethod         string
	IdpMfaOrgID       string
}

// RefreshTokenClaims is a verified refresh token.
type RefreshTokenClaims struct {
	TokenClaims
	RefreshVersion int
	OAuthClientID  string
}

// DelegatedClaims are the tokens of an OAuth client acting for a user. Exactly one of Scopes and
// FullDelegation is set.
type DelegatedClaims struct {
	OAuthClientID    string
	AuthMethod       string
	UserID           string
	TokenVersionID   string
	OrganizationID   string
	IssuingRootOrgID string
	IsMfaVerified    bool
	MfaMethod        string
	Resource         string
	ResourceKind     string
	Scopes           []string
	FullDelegation   bool
}

// TokenSigning is the session version a token carries and how long it lasts ("10d", "15m").
type TokenSigning struct {
	Version   int
	ExpiresIn string
}

func setIfPresent(claims jwt.MapClaims, key, value string) {
	if value != "" {
		claims[key] = value
	}
}

func (s *Service) signSessionToken(c TokenClaims, tokenType string, signing TokenSigning, extra jwt.MapClaims) (string, error) {
	lifetime, ok := parseLifetime(signing.ExpiresIn)
	if !ok {
		return "", errutil.InternalServer("Failed to sign token").WithErrf("invalid token lifetime %q", signing.ExpiresIn)
	}
	now := s.now()
	claims := jwt.MapClaims{
		"authMethod":     c.AuthMethod,
		"authTokenType":  tokenType,
		"userId":         c.UserID,
		"tokenVersionId": c.TokenVersionID,
		"iat":            now.Unix(),
		"exp":            now.Unix() + int64(lifetime/time.Second),
	}
	if tokenType == tokenTypeAccess {
		claims["accessVersion"] = signing.Version
	} else {
		claims["refreshVersion"] = signing.Version
	}
	setIfPresent(claims, "organizationId", c.OrganizationID)
	setIfPresent(claims, "subOrganizationId", c.SubOrganizationID)
	setIfPresent(claims, "issuingRootOrgId", c.IssuingRootOrgID)
	setIfPresent(claims, "mfaMethod", c.MfaMethod)
	setIfPresent(claims, "idpMfaOrgId", c.IdpMfaOrgID)
	if c.IsMfaVerified {
		claims["isMfaVerified"] = true
	}
	for key, value := range extra {
		claims[key] = value
	}
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(s.deps.Config.AuthSecret))
	if err != nil {
		return "", errutil.InternalServer("Failed to sign token").WithErr(err)
	}
	return token, nil
}

func (s *Service) signDelegatedToken(c *DelegatedClaims, tokenType string, signing TokenSigning) (string, error) {
	extra := jwt.MapClaims{"oauthClientId": c.OAuthClientID}
	if c.FullDelegation {
		extra["delegation"] = "full"
	} else {
		extra["scopes"] = c.Scopes
	}
	setIfPresent(extra, "aud", c.Resource)
	setIfPresent(extra, "oauthResourceKind", c.ResourceKind)
	return s.signSessionToken(TokenClaims{
		AuthMethod: c.AuthMethod, UserID: c.UserID, TokenVersionID: c.TokenVersionID,
		OrganizationID: c.OrganizationID, IssuingRootOrgID: c.IssuingRootOrgID,
		IsMfaVerified: c.IsMfaVerified, MfaMethod: c.MfaMethod,
	}, tokenType, signing, extra)
}

type refreshTokenPayload struct {
	jwt.RegisteredClaims
	AuthTokenType     string `json:"authTokenType"`
	AuthMethod        string `json:"authMethod"`
	UserID            string `json:"userId"`
	TokenVersionID    string `json:"tokenVersionId"`
	RefreshVersion    int    `json:"refreshVersion"`
	OrganizationID    string `json:"organizationId"`
	SubOrganizationID string `json:"subOrganizationId"`
	IssuingRootOrgID  string `json:"issuingRootOrgId"`
	IsMfaVerified     bool   `json:"isMfaVerified"`
	MfaMethod         string `json:"mfaMethod"`
	IdpMfaOrgID       string `json:"idpMfaOrgId"`
	OAuthClientID     string `json:"oauthClientId"`
}

func (s *Service) parseToken(token string) (*refreshTokenPayload, error) {
	payload := &refreshTokenPayload{}
	_, err := jwt.ParseWithClaims(token, payload, func(t *jwt.Token) (any, error) {
		if t.Method.Alg() != jwt.SigningMethodHS256.Alg() {
			return nil, jwt.ErrTokenSignatureInvalid
		}
		return []byte(s.deps.Config.AuthSecret), nil
	}, jwt.WithTimeFunc(s.now))
	if err != nil {
		return nil, tokenError(err)
	}
	return payload, nil
}

// tokenError is the 403 TokenError every JWT verification failure becomes, with the messages the
// jsonwebtoken library gave the TS backend.
func tokenError(err error) error {
	message := "invalid token"
	switch {
	case errors.Is(err, jwt.ErrTokenExpired):
		message = "Your token has expired. Please re-authenticate."
	case errors.Is(err, jwt.ErrTokenMalformed):
		message = "The provided access token is malformed. Please use a valid token or generate a new one and try again."
	case errors.Is(err, jwt.ErrTokenSignatureInvalid):
		message = "invalid signature"
	}
	return errutil.Forbidden("%s", message).WithName("TokenError").WithErr(err)
}

// TODO(port): the unit that owns backend/src/lib/ms should expose this (internal/platform/config has
// a private copy).
var lifetimePattern = regexp.MustCompile(`(?i)^(-?(?:\d+)?\.?\d+) *(milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y)?$`)

// parseLifetime reads a duration the way the npm `ms` package does: "10d", "15m", "1.5h"; a bare
// number is milliseconds.
func parseLifetime(value string) (time.Duration, bool) {
	if value == "" || len(value) > 100 {
		return 0, false
	}
	match := lifetimePattern.FindStringSubmatch(value)
	if match == nil {
		return 0, false
	}
	n, err := strconv.ParseFloat(match[1], 64)
	if err != nil {
		return 0, false
	}
	unit := time.Millisecond
	switch name := strings.ToLower(match[2]); {
	case name == "" || strings.HasPrefix(name, "ms") || strings.HasPrefix(name, "mil"):
	case strings.HasPrefix(name, "s"):
		unit = time.Second
	case strings.HasPrefix(name, "m"):
		unit = time.Minute
	case strings.HasPrefix(name, "h"):
		unit = time.Hour
	case strings.HasPrefix(name, "d"):
		unit = 24 * time.Hour
	case strings.HasPrefix(name, "w"):
		unit = 7 * 24 * time.Hour
	case strings.HasPrefix(name, "y"):
		unit = time.Duration(365.25 * 24 * float64(time.Hour))
	}
	return time.Duration(math.Round(n * float64(unit))), true
}

// shorterLifetime returns whichever of the two lasts less, the first on a tie.
func shorterLifetime(first, second string) string {
	a, _ := parseLifetime(first)
	b, _ := parseLifetime(second)
	if a <= b {
		return first
	}
	return second
}
