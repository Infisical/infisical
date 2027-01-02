package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/go-ldap/ldap/v3"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/iputil"
)

const defaultLDAPSearchFilter = "(uid={{username}})"

var anyWhitespace = regexp.MustCompile(`\s`)

type ldapAllowedField struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// ldapAuthRes is the stored config without its encrypted columns.
type ldapAuthRes struct {
	ID                         uuid.UUID          `json:"id"`
	AccessTokenTTL             int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL          int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit    int64              `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs      []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	IdentityID                 uuid.UUID          `json:"identityId"`
	URL                        string             `json:"url"`
	SearchBase                 string             `json:"searchBase"`
	SearchFilter               string             `json:"searchFilter"`
	AllowedFields              []ldapAllowedField `json:"allowedFields"`
	CreatedAt                  time.Time          `json:"createdAt"`
	UpdatedAt                  time.Time          `json:"updatedAt"`
	AccessTokenPeriod          int64              `json:"accessTokenPeriod"`
	TemplateID                 *uuid.UUID         `json:"templateId"`
	LockoutEnabled             bool               `json:"lockoutEnabled"`
	LockoutThreshold           int                `json:"lockoutThreshold"`
	LockoutDurationSeconds     int                `json:"lockoutDurationSeconds"`
	LockoutCounterResetSeconds int                `json:"lockoutCounterResetSeconds"`
}

// ldapAuthReadRes adds what only reading a config decrypts.
type ldapAuthReadRes struct {
	ldapAuthRes
	BindDN        string `json:"bindDN"`
	CACertificate string `json:"ldapCaCertificate,omitempty"`
}

func toLDAPAuthRes(a *models.LDAPAuth) ldapAuthRes {
	rec := a.Record()
	var allowed []ldapAllowedField
	if rec.AllowedFields != nil {
		allowed = make([]ldapAllowedField, len(rec.AllowedFields))
		for i, field := range rec.AllowedFields {
			allowed[i] = ldapAllowedField{Key: field.Key, Value: field.Value}
		}
	}
	return ldapAuthRes{
		ID: rec.ID, AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs),
		IdentityID: rec.IdentityID, URL: rec.URL, SearchBase: rec.SearchBase, SearchFilter: rec.SearchFilter,
		AllowedFields: allowed, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, AccessTokenPeriod: rec.Policy.Period,
		TemplateID: rec.TemplateID, LockoutEnabled: rec.Lockout.Enabled, LockoutThreshold: rec.Lockout.Threshold,
		LockoutDurationSeconds: rec.Lockout.DurationSeconds, LockoutCounterResetSeconds: rec.Lockout.CounterResetSeconds,
	}
}

// ldapConfigAudit records the allowed fields as the request sent them, and no key when it sent none.
type ldapConfigAudit struct {
	IdentityID                 string              `json:"identityId"`
	URL                        string              `json:"url"`
	AccessTokenMaxTTL          int64               `json:"accessTokenMaxTTL"`
	AccessTokenTTL             int64               `json:"accessTokenTTL"`
	AccessTokenNumUsesLimit    int64               `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs      []iputil.TrustedIP  `json:"accessTokenTrustedIps,omitempty"`
	AllowedFields              *[]ldapAllowedField `json:"allowedFields,omitempty"`
	TemplateID                 *uuid.UUID          `json:"templateId"`
	LockoutEnabled             bool                `json:"lockoutEnabled"`
	LockoutThreshold           int                 `json:"lockoutThreshold"`
	LockoutDurationSeconds     int                 `json:"lockoutDurationSeconds"`
	LockoutCounterResetSeconds int                 `json:"lockoutCounterResetSeconds"`
}

func ldapConfigMetadata(identityID string, a *models.LDAPAuth, sentAllowedFields *[]ldapAllowedField) ldapConfigAudit {
	res := toLDAPAuthRes(a)
	return ldapConfigAudit{
		IdentityID: identityID, URL: res.URL, AccessTokenMaxTTL: res.AccessTokenMaxTTL, AccessTokenTTL: res.AccessTokenTTL,
		AccessTokenNumUsesLimit: res.AccessTokenNumUsesLimit, AllowedFields: sentAllowedFields, TemplateID: res.TemplateID,
		LockoutEnabled: res.LockoutEnabled, LockoutThreshold: res.LockoutThreshold,
		LockoutDurationSeconds: res.LockoutDurationSeconds, LockoutCounterResetSeconds: res.LockoutCounterResetSeconds,
	}
}

type (
	ldapLoginReq struct {
		Body struct {
			IdentityID       string  `json:"identityId" validate:"required" doc:"The ID of the machine identity to login."`
			Username         string  `json:"username" validate:"required" doc:"The username of the LDAP user to login."`
			Password         string  `json:"password" validate:"required" doc:"The password of the LDAP user to login."`
			OrganizationSlug *string `json:"organizationSlug" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
		}
	}
	ldapGetReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to retrieve the configuration for."`
	}
	ldapRevokeReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to revoke the configuration for."`
	}
	ldapClearLockoutsReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to clear lockouts from."`
	}
	ldapAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to attach the configuration onto."`
		Body       struct {
			TemplateID                 *string             `json:"templateId" doc:"The ID of the identity auth template to attach the configuration onto."`
			URL                        *string             `json:"url" doc:"The URL of the LDAP server."`
			BindDN                     *string             `json:"bindDN" doc:"The DN of the user to bind to the LDAP server."`
			BindPass                   *string             `json:"bindPass" doc:"The password of the user to bind to the LDAP server."`
			SearchBase                 *string             `json:"searchBase" doc:"The base DN to search for the LDAP user."`
			SearchFilter               *string             `json:"searchFilter" doc:"The filter to use to search for the LDAP user."`
			AllowedFields              *[]ldapAllowedField `json:"allowedFields" doc:"The comma-separated array of key/value pairs of required fields that the LDAP entry must have in order to authenticate."`
			CACertificate              *string             `json:"ldapCaCertificate" doc:"The PEM-encoded CA certificate for the LDAP server."`
			AccessTokenTrustedIPs      *[]trustedIPInput   `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL             *int64              `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds."`
			AccessTokenMaxTTL          *int64              `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds."`
			AccessTokenNumUsesLimit    *int64              `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
			LockoutEnabled             *bool               `json:"lockoutEnabled" doc:"Whether the lockout feature is enabled."`
			LockoutThreshold           *int                `json:"lockoutThreshold" validate:"omitempty,min=1,max=30" doc:"The amount of times login must fail before locking the identity auth method."`
			LockoutDurationSeconds     *int                `json:"lockoutDurationSeconds" validate:"omitempty,min=30,max=86400" doc:"How long an identity auth method lockout lasts."`
			LockoutCounterResetSeconds *int                `json:"lockoutCounterResetSeconds" validate:"omitempty,min=5,max=3600" doc:"How long to wait from the most recent failed login until resetting the lockout counter."`
		}
	}
	ldapUpdateReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update the configuration for."`
		Body       struct {
			URL                        *string             `json:"url" doc:"The new URL of the LDAP server."`
			BindDN                     *string             `json:"bindDN" doc:"The new DN of the user to bind to the LDAP server."`
			BindPass                   *string             `json:"bindPass" doc:"The new password of the user to bind to the LDAP server."`
			SearchBase                 *string             `json:"searchBase" doc:"The new base DN to search for the LDAP user."`
			TemplateID                 *string             `json:"templateId" doc:"The ID of the identity auth template to update the configuration to."`
			SearchFilter               *string             `json:"searchFilter" doc:"The new filter to use to search for the LDAP user."`
			AllowedFields              *[]ldapAllowedField `json:"allowedFields" doc:"The comma-separated list of allowed fields to return from the LDAP user."`
			AccessTokenTrustedIPs      *[]trustedIPInput   `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The new IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL             *int64              `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The new lifetime for an access token in seconds."`
			AccessTokenMaxTTL          *int64              `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The new maximum lifetime for an access token in seconds."`
			AccessTokenNumUsesLimit    *int64              `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The new maximum number of times that an access token can be used."`
			LockoutEnabled             *bool               `json:"lockoutEnabled" doc:"Whether the lockout feature is enabled."`
			LockoutThreshold           *int                `json:"lockoutThreshold" validate:"omitempty,min=1,max=30" doc:"The amount of times login must fail before locking the identity auth method."`
			LockoutDurationSeconds     *int                `json:"lockoutDurationSeconds" validate:"omitempty,min=30,max=86400" doc:"How long an identity auth method lockout lasts."`
			LockoutCounterResetSeconds *int                `json:"lockoutCounterResetSeconds" validate:"omitempty,min=5,max=3600" doc:"How long to wait from the most recent failed login until resetting the lockout counter."`
		}
	}
	ldapAuthEnvelope struct {
		IdentityLDAPAuth ldapAuthRes `json:"identityLdapAuth"`
	}
	ldapAuthReadEnvelope struct {
		IdentityLDAPAuth ldapAuthReadRes `json:"identityLdapAuth"`
	}
	ldapLockoutsClearedRes struct {
		Deleted int `json:"deleted"`
	}
)

// validateLDAPSearchFilter trims the filter and refuses one the directory could not parse.
func validateLDAPSearchFilter(filter *string) error {
	if filter == nil {
		return nil
	}
	*filter = strings.TrimSpace(*filter)
	if *filter == "" {
		return errutil.Invalid("String must contain at least 1 character(s)", "searchFilter")
	}
	if _, err := ldap.CompileFilter(*filter); err != nil {
		return errutil.Invalid("Invalid LDAP search filter", "searchFilter")
	}
	return nil
}

// ldapAllowedFields trims the keys and strips all whitespace from the values.
func ldapAllowedFields(sent *[]ldapAllowedField) []models.LDAPAllowedField {
	if sent == nil {
		return nil
	}
	fields := make([]models.LDAPAllowedField, len(*sent))
	for i, field := range *sent {
		(*sent)[i] = ldapAllowedField{Key: strings.TrimSpace(field.Key), Value: anyWhitespace.ReplaceAllString(field.Value, "")}
		fields[i] = models.LDAPAllowedField{Key: (*sent)[i].Key, Value: (*sent)[i].Value}
	}
	return fields
}

func optionalLDAPTemplateID(sent *string) (*uuid.UUID, error) {
	if sent == nil {
		return nil, nil //nolint:nilnil // no template sent
	}
	id, err := uuid.Parse(strings.TrimSpace(*sent))
	if err != nil {
		return nil, errutil.Invalid("Invalid uuid", "templateId")
	}
	return &id, nil
}

func intOr(v *int, def int) int {
	if v == nil {
		return def
	}
	return *v
}

func (h *Handler) registerLDAP(r *route.Router) {
	tags := []string{"LDAP Auth"}
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[ldapLoginReq, tokenRes]{
		Method:      http.MethodPost,
		Path:        "/ldap-auth/login",
		OperationID: "loginWithLdapAuth",
		Description: "Login with LDAP Auth for machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Validate: func(_ context.Context, req *ldapLoginReq) error {
			b := &req.Body
			b.IdentityID, b.Username, b.Password = strings.TrimSpace(b.IdentityID), strings.TrimSpace(b.Username), strings.TrimSpace(b.Password)
			switch {
			case uuid.Validate(b.IdentityID) != nil:
				return issue("invalid_string", "Identity ID must be a valid UUID", "identityId")
			case b.Username == "":
				return errutil.Invalid("Username is required", "username")
			case len(b.Username) > 255:
				return errutil.Invalid("Username cannot be longer than 255 characters", "username")
			case b.Password == "":
				return errutil.Invalid("Password is required", "password")
			case len(b.Password) > 1024:
				return errutil.Invalid("Password cannot be longer than 1024 characters", "password")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *ldapLoginReq) (*tokenRes, error) {
			if err := validateOrganizationSlug(req.Body.OrganizationSlug); err != nil {
				return nil, err
			}
			login, err := h.svc.LoginLDAP(ctx, &service.LDAPLoginInput{
				IdentityID: req.Body.IdentityID, Username: req.Body.Username, Password: req.Body.Password,
				OrganizationSlug: req.Body.OrganizationSlug, Client: loginClient(ctx),
			})
			if err != nil {
				h.auditRefusedLogin(ctx, err, auditlog.EventTypeLoginIdentityLdapAuthFailed)
				return nil, err
			}
			h.auditLogin(ctx, login.Identity, auditlog.EventTypeLoginIdentityLdapAuth, struct {
				IdentityID   string `json:"identityId"`
				LDAPEmail    any    `json:"ldapEmail,omitempty"`
				LDAPUsername any    `json:"ldapUsername,omitempty"`
			}{login.Auth.IdentityID().String(), login.User["mail"], login.User["uid"]})
			h.telemetry.RecordLogin(ctx, login.Identity.ID().String(), login.Identity.OrgID().String(), auth.IdentityAuthMethodLDAP)
			return &tokenRes{
				AccessToken: login.AccessToken, TokenType: "Bearer", ExpiresIn: login.TokenTTL,
				AccessTokenMaxTTL: login.Auth.Record().Policy.MaxTTL,
			}, nil
		},
	})

	route.Register(r, route.Route[ldapAttachReq, ldapAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/ldap-auth/identities/{identityId}",
		OperationID: "attachLdapAuth",
		Description: "Attach LDAP Auth configuration onto machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *ldapAttachReq) error {
			b := &req.Body
			if b.TemplateID == nil {
				required := []struct {
					name  string
					value *string
				}{{"url", b.URL}, {"bindDN", b.BindDN}, {"bindPass", b.BindPass}, {"searchBase", b.SearchBase}}
				for _, field := range required {
					if field.value == nil {
						return &errutil.ValidationError{Issues: []errutil.Issue{{Code: "invalid_union", Message: "Invalid input", Path: []any{}}}}
					}
				}
			}
			if b.SearchFilter == nil {
				filter := defaultLDAPSearchFilter
				b.SearchFilter = &filter
			}
			if err := validateLDAPSearchFilter(b.SearchFilter); err != nil {
				return err
			}
			if err := validateTrustedIPs(b.AccessTokenTrustedIPs); err != nil {
				return err
			}
			b.AccessTokenTTL, b.AccessTokenMaxTTL = orDefault(b.AccessTokenTTL, 2592000), orDefault(b.AccessTokenMaxTTL, 2592000)
			return validateTTLWithinMax(*b.AccessTokenTTL, *b.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *ldapAttachReq) (*ldapAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			identityID := strings.TrimSpace(req.IdentityID)
			in := service.LDAPAttachInput{
				IdentityID: identityID, SearchFilter: *b.SearchFilter, CACert: strings.TrimSpace(orEmpty(b.CACertificate)),
				AllowedFields: ldapAllowedFields(b.AllowedFields),
				Lockout: mi.LockoutRecord{
					Enabled: b.LockoutEnabled == nil || *b.LockoutEnabled, Threshold: intOr(b.LockoutThreshold, 3),
					DurationSeconds: intOr(b.LockoutDurationSeconds, 300), CounterResetSeconds: intOr(b.LockoutCounterResetSeconds, 30),
				},
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: orDefault(b.AccessTokenNumUsesLimit, 0), TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			}
			if in.Policy.TrustedIPs == nil {
				in.Policy.TrustedIPs = defaultTrustedIPs
			}
			// With a template the connection fields are dropped, as the TypeScript schema strips them.
			if in.TemplateID, err = optionalLDAPTemplateID(b.TemplateID); err != nil {
				return nil, err
			}
			if in.TemplateID == nil {
				in.URL, in.BindDN = strings.TrimSpace(*b.URL), strings.TrimSpace(*b.BindDN)
				in.BindPass, in.SearchBase = strings.TrimSpace(*b.BindPass), strings.TrimSpace(*b.SearchBase)
			}
			config, err := h.svc.AttachLDAP(ctx, actor, &in)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeAddIdentityLdapAuth, Metadata: ldapConfigMetadata(identityID, config.Auth, b.AllowedFields),
			}})
			h.recordMethodTelemetry(ctx, telemetryAttached, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodLDAP)
			return &ldapAuthEnvelope{IdentityLDAPAuth: toLDAPAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[ldapUpdateReq, ldapAuthEnvelope]{
		Method:      http.MethodPatch,
		Path:        "/ldap-auth/identities/{identityId}",
		OperationID: "updateLdapAuth",
		Description: "Update LDAP Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *ldapUpdateReq) error {
			b := &req.Body
			connection := []struct {
				name  string
				value *string
			}{{"url", b.URL}, {"bindDN", b.BindDN}, {"bindPass", b.BindPass}, {"searchBase", b.SearchBase}}
			for _, field := range connection {
				if field.value == nil {
					continue
				}
				if *field.value = strings.TrimSpace(*field.value); *field.value == "" {
					return errutil.Invalid("String must contain at least 1 character(s)", field.name)
				}
			}
			if err := validateLDAPSearchFilter(b.SearchFilter); err != nil {
				return err
			}
			if err := validateTrustedIPs(b.AccessTokenTrustedIPs); err != nil {
				return err
			}
			return validateOptionalTTLWithinMax(b.AccessTokenTTL, b.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *ldapUpdateReq) (*ldapAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			identityID := strings.TrimSpace(req.IdentityID)
			in := service.LDAPUpdateInput{
				IdentityID: identityID, URL: orEmpty(b.URL), BindDN: orEmpty(b.BindDN), BindPass: orEmpty(b.BindPass),
				SearchBase: orEmpty(b.SearchBase), SearchFilter: b.SearchFilter, AllowedFields: ldapAllowedFields(b.AllowedFields),
				Lockout: service.LDAPLockoutInput{
					Enabled: b.LockoutEnabled, Threshold: b.LockoutThreshold,
					DurationSeconds: b.LockoutDurationSeconds, CounterResetSeconds: b.LockoutCounterResetSeconds,
				},
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: b.AccessTokenNumUsesLimit, TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			}
			if in.TemplateID, err = optionalLDAPTemplateID(b.TemplateID); err != nil {
				return nil, err
			}
			config, err := h.svc.UpdateLDAP(ctx, actor, &in)
			if err != nil {
				return nil, err
			}
			metadata := ldapConfigMetadata(identityID, config.Auth, b.AllowedFields)
			metadata.AccessTokenTrustedIPs = auditTrustedIPs(config.Auth.Record().Policy.TrustedIPs)
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateIdentityLdapAuth, Metadata: metadata,
			}})
			h.recordMethodTelemetry(ctx, telemetryUpdated, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodLDAP)
			return &ldapAuthEnvelope{IdentityLDAPAuth: toLDAPAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[ldapGetReq, ldapAuthReadEnvelope]{
		Method:      http.MethodGet,
		Path:        "/ldap-auth/identities/{identityId}",
		OperationID: "getLdapAuth",
		Description: "Retrieve LDAP Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.ReadLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *ldapGetReq) (*ldapAuthReadEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.GetLDAP(ctx, actor, strings.TrimSpace(req.IdentityID))
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeGetIdentityLdapAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			return &ldapAuthReadEnvelope{IdentityLDAPAuth: ldapAuthReadRes{
				ldapAuthRes: toLDAPAuthRes(config.Auth), BindDN: config.BindDN, CACertificate: config.CACert,
			}}, nil
		},
	})

	route.Register(r, route.Route[ldapRevokeReq, ldapAuthEnvelope]{
		Method:      http.MethodDelete,
		Path:        "/ldap-auth/identities/{identityId}",
		OperationID: "deleteLdapAuth",
		Description: "Delete LDAP Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *ldapRevokeReq) (*ldapAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.RevokeLDAP(ctx, actor, strings.TrimSpace(req.IdentityID))
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeRevokeIdentityLdapAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			h.recordMethodTelemetry(ctx, telemetryRevoked, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodLDAP)
			return &ldapAuthEnvelope{IdentityLDAPAuth: toLDAPAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[ldapClearLockoutsReq, ldapLockoutsClearedRes]{
		Method:      http.MethodPost,
		Path:        "/ldap-auth/identities/{identityId}/clear-lockouts",
		OperationID: "clearLdapAuthLockouts",
		Description: "Clear LDAP Auth Lockouts for machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *ldapClearLockoutsReq) (*ldapLockoutsClearedRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			cleared, err := h.svc.ClearLDAPLockouts(ctx, actor, strings.TrimSpace(req.IdentityID))
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeClearIdentityLdapAuthLockouts, Metadata: identityIDAudit{cleared.IdentityID},
			}})
			return &ldapLockoutsClearedRes{Deleted: cleared.Deleted}, nil
		},
	})
}
