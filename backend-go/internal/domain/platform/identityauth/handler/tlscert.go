package handler

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/iputil"
)

// ClientCertificateHeaders names the headers a TLS-terminating proxy forwards the client
// certificate in. Chain is only read for RFC 9440 values and may be empty.
type ClientCertificateHeaders struct {
	Leaf  string
	Chain string
}

var rfc9440ByteSequence = regexp.MustCompile(`^:([A-Za-z0-9+/]+={0,2}):$`)

// read returns the forwarded certificate chain, "" when the proxy sent none. A leaf that starts
// with ":" is an RFC 9440 byte sequence (Client-Cert, with Client-Cert-Chain beside it) and is
// turned into PEM; anything else is passed on as the percent-encoded PEM chain it already is.
func (h ClientCertificateHeaders) read(r *http.Request) string {
	if h.Leaf == "" {
		return ""
	}
	leaf := strings.Join(r.Header.Values(h.Leaf), ", ")
	if !strings.HasPrefix(leaf, ":") {
		return leaf
	}
	items := []string{leaf}
	if h.Chain != "" {
		if chain := strings.Join(r.Header.Values(h.Chain), ", "); strings.TrimSpace(chain) != "" {
			items = append(items, strings.Split(chain, ",")...)
		}
	}
	pems := make([]string, len(items))
	for i, item := range items {
		match := rfc9440ByteSequence.FindStringSubmatch(strings.TrimSpace(item))
		if match == nil {
			return leaf
		}
		var lines []string
		for encoded := match[1]; encoded != ""; {
			n := min(64, len(encoded))
			lines, encoded = append(lines, encoded[:n]), encoded[n:]
		}
		pems[i] = "-----BEGIN CERTIFICATE-----\n" + strings.Join(lines, "\n") + "\n-----END CERTIFICATE-----"
	}
	return strings.Join(pems, "\n")
}

// nodeBuffer is a bytea column as the TS API answers it: Node's JSON form of a Buffer.
type nodeBuffer []byte

func (b nodeBuffer) MarshalJSON() ([]byte, error) {
	data := make([]int, len(b))
	for i, v := range b {
		data[i] = int(v)
	}
	return json.Marshal(struct {
		Type string `json:"type"`
		Data []int  `json:"data"`
	}{"Buffer", data})
}

// tlsCertAuthRes is the wire shape (IdentityTlsCertAuthsSchema, with the SAN allow list as an array).
type tlsCertAuthRes struct {
	ID                           uuid.UUID          `json:"id"`
	AccessTokenTTL               int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL            int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit      int64              `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs        []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	CreatedAt                    time.Time          `json:"createdAt"`
	UpdatedAt                    time.Time          `json:"updatedAt"`
	IdentityID                   uuid.UUID          `json:"identityId"`
	AllowedCommonNames           *string            `json:"allowedCommonNames"`
	EncryptedCACertificate       nodeBuffer         `json:"encryptedCaCertificate"`
	AllowedSubjectAltNames       *[]string          `json:"allowedSubjectAltNames"`
	VerifyClientCertificateChain bool               `json:"verifyClientCertificateChain"`
	BindAccessTokenToCertificate bool               `json:"bindAccessTokenToCertificate"`
}

type tlsCertAuthReadRes struct {
	tlsCertAuthRes
	CACertificate string `json:"caCertificate"`
}

func sanListRes(entries []string) *[]string {
	if len(entries) == 0 {
		return nil
	}
	return &entries
}

func toTLSCertAuthRes(a *models.TLSCertAuth) tlsCertAuthRes {
	rec := a.Record()
	return tlsCertAuthRes{
		ID: rec.ID, AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs),
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, IdentityID: rec.IdentityID,
		AllowedCommonNames: rec.AllowedCommonNames, EncryptedCACertificate: rec.EncryptedCACertificate,
		AllowedSubjectAltNames:       sanListRes(rec.AllowedSubjectAltNames),
		VerifyClientCertificateChain: rec.VerifyChain, BindAccessTokenToCertificate: rec.BindTokenToCertificate,
	}
}

type tlsCertConfigAudit struct {
	IdentityID                   string             `json:"identityId"`
	AllowedCommonNames           *string            `json:"allowedCommonNames"`
	AllowedSubjectAltNames       *[]string          `json:"allowedSubjectAltNames"`
	VerifyClientCertificateChain bool               `json:"verifyClientCertificateChain"`
	BindAccessTokenToCertificate bool               `json:"bindAccessTokenToCertificate"`
	AccessTokenTTL               int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL            int64              `json:"accessTokenMaxTTL"`
	AccessTokenTrustedIPs        []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	AccessTokenNumUsesLimit      int64              `json:"accessTokenNumUsesLimit"`
}

func tlsCertConfigMetadata(a *models.TLSCertAuth) tlsCertConfigAudit {
	rec := a.Record()
	return tlsCertConfigAudit{
		IdentityID: rec.IdentityID.String(), AllowedCommonNames: rec.AllowedCommonNames,
		AllowedSubjectAltNames:       sanListRes(rec.AllowedSubjectAltNames),
		VerifyClientCertificateChain: rec.VerifyChain, BindAccessTokenToCertificate: rec.BindTokenToCertificate,
		AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs), AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit,
	}
}

type (
	tlsCertLoginReq struct {
		Body struct {
			IdentityID       string  `json:"identityId" validate:"required" doc:"The ID of the machine identity to login."`
			OrganizationSlug *string `json:"organizationSlug" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
		}
	}

	tlsCertGetReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to retrieve the auth method for."`
	}

	tlsCertRevokeReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to revoke the auth method for."`
	}

	// tlsCertNames are the allow lists, raw so that null (clear) can be told from left out (keep).
	tlsCertNames struct {
		AllowedCommonNames     json.RawMessage `json:"allowedCommonNames" doc:"The comma-separated list of trusted common names that are allowed to authenticate with Infisical."`
		AllowedSubjectAltNames json.RawMessage `json:"allowedSubjectAltNames" doc:"The list of trusted subject alternative names that are allowed to authenticate with Infisical. Prefix non-DNS values with their type, e.g. URI:spiffe://example.org/workload."`
	}

	tlsCertAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to attach the configuration onto."`
		Body       struct {
			tlsCertNames
			CACertificate                *string           `json:"caCertificate" validate:"required,min=1,max=10240" doc:"The PEM-encoded CA certificate to validate client certificates."`
			VerifyClientCertificateChain bool              `json:"verifyClientCertificateChain" doc:"When enabled, the CA certificate is a trust anchor and the client certificate may be issued by an intermediate CA forwarded with it."`
			BindAccessTokenToCertificate bool              `json:"bindAccessTokenToCertificate" doc:"When enabled, issued access tokens can only be used over a connection presenting the certificate that logged in."`
			AccessTokenTrustedIPs        *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL               *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL            *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit      *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		}
	}

	tlsCertUpdateReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update the auth method for."`
		Body       struct {
			tlsCertNames
			CACertificate                *string           `json:"caCertificate" validate:"omitempty,min=1,max=10240" doc:"The new PEM-encoded CA certificate to validate client certificates."`
			VerifyClientCertificateChain *bool             `json:"verifyClientCertificateChain" doc:"When enabled, the CA certificate is a trust anchor and the client certificate may be issued by an intermediate CA forwarded with it."`
			BindAccessTokenToCertificate *bool             `json:"bindAccessTokenToCertificate" doc:"When enabled, issued access tokens can only be used over a connection presenting the certificate that logged in."`
			AccessTokenTrustedIPs        *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The new IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL               *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The new lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenNumUsesLimit      *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The new maximum number of times that an access token can be used."`
			AccessTokenMaxTTL            *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The new maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
		}
	}

	tlsCertAuthEnvelope struct {
		IdentityTLSCertAuth tlsCertAuthRes `json:"identityTlsCertAuth"`
	}

	tlsCertAuthReadEnvelope struct {
		IdentityTLSCertAuth tlsCertAuthReadRes `json:"identityTlsCertAuth"`
	}
)

const maxAllowedSubjectAltNamesLength = 4096

// allowedNames are a request's allow lists after validation. A Sent list that is nil was null.
type allowedNames struct {
	CommonNames     *string
	CommonNamesSent bool
	SubjectAltNames []string
	SANsSent        bool
}

func (n *tlsCertNames) parse() (allowedNames, error) {
	var names allowedNames
	var err error
	if names.CommonNames, names.CommonNamesSent, err = optionalString(n.AllowedCommonNames, "allowedCommonNames"); err != nil {
		return names, err
	}
	if names.CommonNames != nil {
		if *names.CommonNames == "" {
			return names, issue("too_small", "String must contain at least 1 character(s)", "allowedCommonNames")
		}
		entries := strings.Split(*names.CommonNames, ",")
		for i := range entries {
			entries[i] = strings.TrimSpace(entries[i])
		}
		joined := strings.Join(entries, ",")
		names.CommonNames = &joined
	}

	raw := strings.TrimSpace(string(n.AllowedSubjectAltNames))
	if raw == "" {
		return names, nil
	}
	names.SANsSent = true
	if raw == "null" {
		return names, nil
	}
	if json.Unmarshal(n.AllowedSubjectAltNames, &names.SubjectAltNames) != nil {
		return names, errutil.Invalid("Expected array, received string", "allowedSubjectAltNames")
	}
	if names.SubjectAltNames == nil {
		names.SubjectAltNames = []string{}
	}
	var invalid []string
	for i, entry := range names.SubjectAltNames {
		entry = strings.TrimSpace(entry)
		names.SubjectAltNames[i] = entry
		if entry == "" {
			return names, errutil.Invalid("Subject alternative name entries cannot be empty", "allowedSubjectAltNames", i)
		}
		if !models.IsValidAllowedSubjectAltName(entry) {
			invalid = append(invalid, entry)
		}
	}
	if len(invalid) > 0 {
		noun := "entry"
		if len(invalid) > 1 {
			noun = "entries"
		}
		return names, errutil.Invalid(fmt.Sprintf(
			`Invalid subject alternative name %s: %s. Prefix non-DNS values with their type (e.g. "URI:spiffe://...", "IP:10.0.0.1", "EMAIL:svc@example.com").`,
			noun, strings.Join(invalid, ", ")), "allowedSubjectAltNames")
	}
	if serialized := models.SerializeAllowedSubjectAltNames(names.SubjectAltNames); serialized != nil && len(*serialized) > maxAllowedSubjectAltNamesLength {
		return names, errutil.Invalid(
			fmt.Sprintf("Allowed subject alternative names must not exceed %d characters in total.", maxAllowedSubjectAltNamesLength),
			"allowedSubjectAltNames")
	}
	return names, nil
}

func validateCACertificate(caCertificate *string) error {
	if caCertificate != nil && !models.IsReadableCACertificate(*caCertificate) {
		return errutil.Invalid("Invalid CA Certificate.", "caCertificate")
	}
	return nil
}

func (h *Handler) registerTLSCert(r *route.Router) {
	tags := []string{"TLS Certificate Auth"}
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[tlsCertLoginReq, tokenRes]{
		Method:      http.MethodPost,
		Path:        "/tls-cert-auth/login",
		OperationID: "loginWithTlsCertAuth",
		Description: "Login with TLS Certificate Auth for machine identity",
		Tags:        tags,
		RateLimit:   IdentityLoginLimit,
		Handler: func(ctx context.Context, req *tlsCertLoginReq) (*tokenRes, error) {
			if err := validateOrganizationSlug(req.Body.OrganizationSlug); err != nil {
				return nil, err
			}
			identityID := strings.TrimSpace(req.Body.IdentityID)
			if err := h.checkLoginLimit(ctx, identityID); err != nil {
				return nil, err
			}
			login, err := h.loginTLSCert(ctx, identityID, req.Body.OrganizationSlug)
			if err != nil {
				h.auditRefusedLogin(ctx, err, auditlog.EventTypeLoginIdentityTlsCertAuthFailed)
				return nil, err
			}
			h.auditLogin(ctx, login.Identity, auditlog.EventTypeLoginIdentityTlsCertAuth, struct {
				IdentityID            string `json:"identityId"`
				IdentityAccessTokenID string `json:"identityAccessTokenId"`
				IdentityTLSCertAuthID string `json:"identityTlsCertAuthId"`
			}{login.Auth.IdentityID().String(), login.TokenID.String(), login.Auth.ID().String()})
			h.telemetry.RecordLogin(ctx, login.Identity.ID().String(), login.Identity.OrgID().String(), auth.IdentityAuthMethodTLSCert)
			return &tokenRes{
				AccessToken: login.AccessToken, TokenType: "Bearer", ExpiresIn: login.TokenTTL,
				AccessTokenMaxTTL: login.Auth.Record().Policy.MaxTTL,
			}, nil
		},
	})

	route.Register(r, route.Route[tlsCertAttachReq, tlsCertAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/tls-cert-auth/identities/{identityId}",
		OperationID: "attachTlsCertAuth",
		Description: "Attach TLS Certificate Auth configuration onto machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *tlsCertAttachReq) error {
			b := &req.Body
			if _, err := b.parse(); err != nil {
				return err
			}
			if err := validateCACertificate(b.CACertificate); err != nil {
				return err
			}
			if err := validateTrustedIPs(b.AccessTokenTrustedIPs); err != nil {
				return err
			}
			b.AccessTokenTTL, b.AccessTokenMaxTTL = orDefault(b.AccessTokenTTL, 2592000), orDefault(b.AccessTokenMaxTTL, 2592000)
			return validateTTLWithinMax(*b.AccessTokenTTL, *b.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *tlsCertAttachReq) (*tlsCertAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			names, err := b.parse()
			if err != nil {
				return nil, err
			}
			ips := trustedIPs(b.AccessTokenTrustedIPs)
			if ips == nil {
				ips = defaultTrustedIPs
			}
			config, err := h.svc.AttachTLSCert(ctx, actor, &service.TLSCertAttachInput{
				IdentityID: strings.TrimSpace(req.IdentityID), CACertificate: *b.CACertificate,
				AllowedCommonNames: names.CommonNames, AllowedSubjectAltNames: names.SubjectAltNames,
				VerifyChain: b.VerifyClientCertificateChain, BindTokenToCertificate: b.BindAccessTokenToCertificate,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: orDefault(b.AccessTokenNumUsesLimit, 0), TrustedIPs: ips,
				},
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeAddIdentityTlsCertAuth, Metadata: tlsCertConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryAttached, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodTLSCert)
			return &tlsCertAuthEnvelope{IdentityTLSCertAuth: toTLSCertAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[tlsCertUpdateReq, tlsCertAuthEnvelope]{
		Method:      http.MethodPatch,
		Path:        "/tls-cert-auth/identities/{identityId}",
		OperationID: "updateTlsCertAuth",
		Description: "Update TLS Certificate Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *tlsCertUpdateReq) error {
			b := &req.Body
			if _, err := b.parse(); err != nil {
				return err
			}
			if err := validateCACertificate(b.CACertificate); err != nil {
				return err
			}
			if err := validateTrustedIPs(b.AccessTokenTrustedIPs); err != nil {
				return err
			}
			return validateOptionalTTLWithinMax(b.AccessTokenTTL, b.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *tlsCertUpdateReq) (*tlsCertAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			names, err := b.parse()
			if err != nil {
				return nil, err
			}
			in := service.TLSCertUpdateInput{
				IdentityID:         req.IdentityID,
				AllowedCommonNames: names.CommonNames, ClearAllowedCommonNames: names.CommonNamesSent && names.CommonNames == nil,
				AllowedSubjectAltNames: names.SubjectAltNames, ClearAllowedSubjectAltNames: names.SANsSent && len(names.SubjectAltNames) == 0,
				VerifyChain: b.VerifyClientCertificateChain, BindTokenToCertificate: b.BindAccessTokenToCertificate,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL, NumUsesLimit: b.AccessTokenNumUsesLimit,
					TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			}
			if b.CACertificate != nil {
				in.CACertificate = *b.CACertificate
			}
			config, err := h.svc.UpdateTLSCert(ctx, actor, &in)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateIdentityTlsCertAuth, Metadata: tlsCertConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryUpdated, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodTLSCert)
			return &tlsCertAuthEnvelope{IdentityTLSCertAuth: toTLSCertAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[tlsCertGetReq, tlsCertAuthReadEnvelope]{
		Method:      http.MethodGet,
		Path:        "/tls-cert-auth/identities/{identityId}",
		OperationID: "getTlsCertAuth",
		Description: "Retrieve TLS Certificate Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.ReadLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *tlsCertGetReq) (*tlsCertAuthReadEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.GetTLSCert(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeGetIdentityTlsCertAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			return &tlsCertAuthReadEnvelope{IdentityTLSCertAuth: tlsCertAuthReadRes{
				tlsCertAuthRes: toTLSCertAuthRes(config.Auth), CACertificate: config.CACertificate,
			}}, nil
		},
	})

	route.Register(r, route.Route[tlsCertRevokeReq, tlsCertAuthEnvelope]{
		Method:      http.MethodDelete,
		Path:        "/tls-cert-auth/identities/{identityId}",
		OperationID: "deleteTlsCertAuth",
		Description: "Delete TLS Certificate Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *tlsCertRevokeReq) (*tlsCertAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.RevokeTLSCert(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeRevokeIdentityTlsCertAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			h.recordMethodTelemetry(ctx, telemetryRevoked, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodTLSCert)
			return &tlsCertAuthEnvelope{IdentityTLSCertAuth: toTLSCertAuthRes(config.Auth)}, nil
		},
	})
}

func (h *Handler) loginTLSCert(ctx context.Context, identityID string, organizationSlug *string) (*service.TLSCertLogin, error) {
	clientCertificate := h.clientCertHeaders.read(route.Request(ctx))
	if clientCertificate == "" {
		return nil, errutil.BadRequest("Missing TLS certificate in header")
	}
	return h.svc.LoginTLSCert(ctx, service.TLSCertLoginInput{
		IdentityID: identityID, ClientCertificate: clientCertificate, OrganizationSlug: organizationSlug, Client: loginClient(ctx),
	})
}
