// Package service is the ACME server (RFC 8555) behind /api/v1/cert-manager/acme: every POST is a
// JWS signed by the account key, answered with a fresh replay nonce.
package service

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
	"github.com/infisical/api/internal/domain/certificates/acme/store"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

// Call is one signed ACME request: the URL it was sent to and its JWS body.
type Call struct {
	RequestURL    string
	ProfileID     uuid.UUID
	ApplicationID *uuid.UUID
	JWS           FlattenedJWS
	Client        RequestInfo
}

// Reply carries the status and the Location and Link headers of an ACME response.
type Reply struct {
	Status   int
	Location string
	Links    []string
}

type Directory struct {
	NewNonce                string
	NewAccount              string
	NewOrder                string
	ExternalAccountRequired bool
}

type AccountView struct {
	Contact []string
	Orders  string
}

type OrderView struct {
	Status         models.OrderStatus
	Expires        time.Time
	NotBefore      *time.Time
	NotAfter       *time.Time
	Identifiers    []models.Identifier
	Authorizations []string
	Finalize       string
	Certificate    *string
}

type AuthorizationView struct {
	Status     models.AuthStatus
	Expires    time.Time
	Identifier models.Identifier
	Wildcard   bool
	Challenges []ChallengeView
}

type ChallengeView struct {
	Type   models.ChallengeType
	URL    string
	Status models.ChallengeStatus
	Token  string
}

func (s *Service) profile(ctx context.Context, profileID uuid.UUID) (*Profile, error) {
	profile, err := s.deps.Profiles.FindProfile(ctx, profileID)
	if err != nil {
		return nil, err
	}
	if profile == nil {
		return nil, errutil.NotFound("Certificate profile not found")
	}
	return profile, nil
}

// acmeProfile is the TS validateAcmeProfile: an application may enroll through any profile it is
// bound to, otherwise the profile itself must use ACME enrollment.
func (s *Service) acmeProfile(ctx context.Context, profileID uuid.UUID, applicationID *uuid.UUID) (*Profile, error) {
	profile, err := s.profile(ctx, profileID)
	if err != nil {
		return nil, err
	}
	if applicationID == nil && profile.EnrollmentType != enrollmentTypeACME {
		return nil, errutil.NotFound("Certificate profile is not configured for ACME enrollment")
	}
	return profile, nil
}

func (s *Service) applicationOfAccount(ctx context.Context, account *models.Account) (*uuid.UUID, error) {
	if account == nil || account.ApplicationProfileID() == nil {
		return nil, nil
	}
	return s.deps.Profiles.FindApplicationIDByBinding(ctx, *account.ApplicationProfileID())
}

func (s *Service) enabledApplicationConfig(ctx context.Context, applicationID, profileID uuid.UUID) (*EnrollmentConfig, error) {
	binding, err := s.deps.Profiles.FindApplicationBinding(ctx, applicationID, profileID)
	if err != nil {
		return nil, err
	}
	if binding == nil || binding.AcmeConfig == nil {
		return nil, models.Unauthorized("ACME enrollment is not enabled for this application")
	}
	return binding.AcmeConfig, nil
}

func (s *Service) Directory(ctx context.Context, profileID uuid.UUID, applicationID *uuid.UUID) (*Directory, error) {
	profile, err := s.acmeProfile(ctx, profileID, applicationID)
	if err != nil {
		return nil, err
	}
	skipEAB := profile.AcmeConfig != nil && profile.AcmeConfig.SkipEABBinding
	if applicationID != nil {
		binding, err := s.deps.Profiles.FindApplicationBinding(ctx, *applicationID, profile.ID)
		if err != nil {
			return nil, err
		}
		skipEAB = binding != nil && binding.AcmeConfig != nil && binding.AcmeConfig.SkipEABBinding
	}
	return &Directory{
		NewNonce:                s.url(profile.ID, "/new-nonce"),
		NewAccount:              s.applicationURL(profile.ID, applicationID, "/new-account"),
		NewOrder:                s.url(profile.ID, "/new-order"),
		ExternalAccountRequired: !skipEAB,
	}, nil
}

// NewNonce stores a single-use nonce; every successful response carries one.
func (s *Service) NewNonce(ctx context.Context, profileID uuid.UUID) (string, error) {
	if _, err := s.profile(ctx, profileID); err != nil {
		return "", err
	}
	nonce, err := randomToken()
	if err != nil {
		return "", err
	}
	if err := s.deps.Nonces.SetItemWithExpiry(ctx, keystore.PrefixPkiAcmeNonce(nonce), keystore.TTLPkiAcmeNonce, nonce); err != nil {
		return "", errutil.InternalServer("Failed to store ACME nonce").WithErrf("acme.NewNonce: %w", err)
	}
	return nonce, nil
}

func randomToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// checkHeader runs the checks the TS backend makes after the signature verifies, consuming the nonce last.
func (s *Service) checkHeader(ctx context.Context, header protectedHeader, requestURL string) error {
	for _, f := range []struct {
		name  string
		value *string
	}{{"alg", header.Alg}, {"nonce", header.Nonce}, {"url", header.URL}} {
		if f.value == nil {
			return invalidPayload(requiredIssue(f.name))
		}
	}
	if header.KID != "" && len(header.JWK) > 0 {
		return models.Malformed("Both JWK and KID are provided in the protected header")
	}
	signedURL, ok := normalizeURL(*header.URL)
	if !ok {
		return models.Malformed("Invalid URL in the protected header")
	}
	if actual, _ := normalizeURL(requestURL); signedURL != actual {
		return models.Malformed("URL mismatch in the protected header")
	}
	if *header.Nonce == "" {
		return models.Malformed("Nonce is required in the protected header")
	}
	deleted, err := s.deps.Nonces.DeleteItem(ctx, keystore.PrefixPkiAcmeNonce(*header.Nonce))
	if err != nil {
		return errutil.InternalServer("Failed to check ACME nonce").WithErrf("acme.checkHeader: %w", err)
	}
	if deleted != 1 {
		return models.BadNonce("Invalid nonce")
	}
	return nil
}

// normalizeURL mirrors WHATWG URL's href for http(s) URLs, which the TS backend compares.
func normalizeURL(raw string) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	if port := u.Port(); port != "" && !(scheme == "http" && port == "80") && !(scheme == "https" && port == "443") {
		host += ":" + port
	} else if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	path := u.EscapedPath()
	if path == "" {
		path = "/"
	}
	out := scheme + "://" + host + path
	if u.RawQuery != "" || u.ForceQuery {
		out += "?" + u.RawQuery
	}
	return out, true
}

type newAccountRequest struct {
	alg     string
	jwk     []byte
	payload createAccountPayload
}

func (s *Service) verifyNewAccount(ctx context.Context, call Call) (*newAccountRequest, error) {
	header, payload, err := verifyJWS(call.JWS, func(h protectedHeader) ([]byte, error) {
		if len(h.JWK) == 0 {
			return nil, models.Malformed("JWK is required in the protected header")
		}
		return h.JWK, nil
	})
	if err != nil {
		return nil, err
	}
	if err := s.checkHeader(ctx, header, call.RequestURL); err != nil {
		return nil, err
	}
	var p createAccountPayload
	if err := decodePayload(payload, &p, false); err != nil {
		return nil, err
	}
	if err := p.validate(); err != nil {
		return nil, err
	}
	return &newAccountRequest{alg: header.alg(), jwk: header.JWK, payload: p}, nil
}

// verifyAccount authenticates a request signed by an existing account. expectedAccountID is the
// account a URL names, which must be the signer.
func (s *Service) verifyAccount(ctx context.Context, call Call, expectedAccountID *uuid.UUID) (*models.Account, []byte, error) {
	profile, err := s.profile(ctx, call.ProfileID)
	if err != nil {
		return nil, nil, err
	}
	var account *models.Account
	header, payload, err := verifyJWS(call.JWS, func(h protectedHeader) ([]byte, error) {
		if h.KID == "" {
			return nil, models.Malformed("KID is required in the protected header")
		}
		accountID, err := s.accountIDFromKID(h.KID, call.ProfileID)
		if err != nil {
			return nil, err
		}
		if expectedAccountID != nil && accountID != *expectedAccountID {
			return nil, models.AccountDoesNotExist("ACME resource not found")
		}
		if account, err = s.deps.Store.FindAccount(ctx, profile.ID, accountID); err != nil {
			return nil, err
		}
		if account == nil {
			return nil, models.AccountDoesNotExist("ACME account not found")
		}
		if err := account.CheckAlg(h.alg()); err != nil {
			return nil, err
		}
		return account.PublicKey(), nil
	})
	if err != nil {
		return nil, nil, err
	}
	if err := s.checkHeader(ctx, header, call.RequestURL); err != nil {
		return nil, nil, err
	}
	return account, payload, nil
}

func (s *Service) accountReply(status int, profileID, accountID uuid.UUID) Reply {
	return Reply{Status: status, Location: s.url(profileID, "/accounts/"+accountID.String()), Links: []string{s.directoryLink(profileID)}}
}

func (s *Service) accountView(profileID uuid.UUID, account *models.Account) *AccountView {
	return &AccountView{Contact: account.Emails(), Orders: s.url(profileID, "/accounts/"+account.ID().String()+"/orders")}
}

func profileActor(profileID uuid.UUID) auditlog.Actor {
	return auditlog.Actor{Type: auditlog.ActorTypeAcmeProfile, Metadata: auditlog.ProfileActorMetadata{ProfileID: profileID.String()}}
}

func accountActor(profileID, accountID uuid.UUID) auditlog.Actor {
	return auditlog.Actor{Type: auditlog.ActorTypeAcmeAccount, Metadata: auditlog.AcmeAccountActorMetadata{ProfileID: profileID.String(), AccountID: accountID.String()}}
}

// CreateAccount registers the signing key, or returns the account already registered for it.
func (s *Service) CreateAccount(ctx context.Context, call Call) (*AccountView, Reply, error) {
	req, err := s.verifyNewAccount(ctx, call)
	if err != nil {
		return nil, Reply{}, err
	}
	profile, err := s.acmeProfile(ctx, call.ProfileID, call.ApplicationID)
	if err != nil {
		return nil, Reply{}, err
	}
	thumbprint, err := JWKThumbprint(req.jwk)
	if err != nil {
		return nil, Reply{}, models.Malformed("Failed to verify JWS payload")
	}
	config := profile.AcmeConfig
	var bindingID *uuid.UUID
	expectedEABKID := profile.ID.String()
	if call.ApplicationID != nil {
		binding, err := s.deps.Profiles.FindApplicationBinding(ctx, *call.ApplicationID, profile.ID)
		if err != nil {
			return nil, Reply{}, err
		}
		config, expectedEABKID = nil, ""
		if binding != nil {
			bindingID, config = &binding.ID, binding.AcmeConfig
		}
		if config != nil {
			expectedEABKID = config.ID.String()
		}
	}
	existing, err := s.deps.Store.FindAccountByKey(ctx, call.ProfileID, req.alg, thumbprint, bindingID)
	if err != nil {
		return nil, Reply{}, err
	}
	if req.payload.OnlyReturnExisting {
		if existing == nil {
			return nil, Reply{}, models.AccountDoesNotExist("ACME account not found")
		}
		return s.accountView(profile.ID, existing), s.accountReply(200, profile.ID, existing.ID()), nil
	}
	skipEAB := config != nil && config.SkipEABBinding
	if !skipEAB && req.payload.ExternalAccountBinding == nil {
		return nil, Reply{}, models.ExternalAccountRequired("External account binding is required")
	}
	if existing != nil {
		if err := s.deps.Audit.Record(ctx, AuditEntry{
			ProjectID: profile.ProjectID, Actor: profileActor(profile.ID), Client: call.Client,
			Event: auditlog.Event{Type: auditlog.EventTypeRetrieveAcmeAccount, Metadata: auditlog.RetrieveAcmeAccountEventMetadata{
				AccountID: existing.ID().String(), PublicKeyThumbprint: thumbprint,
			}},
		}); err != nil {
			return nil, Reply{}, err
		}
		return s.accountView(profile.ID, existing), s.accountReply(200, profile.ID, existing.ID()), nil
	}
	if req.payload.ExternalAccountBinding != nil && !skipEAB {
		if err := s.checkExternalAccountBinding(ctx, profile, call.ApplicationID, config, expectedEABKID, thumbprint, *req.payload.ExternalAccountBinding); err != nil {
			return nil, Reply{}, err
		}
	}
	account, err := s.deps.Store.CreateAccount(ctx, models.NewAccount(models.NewAccountInput{
		ProfileID: profile.ID, ApplicationProfileID: bindingID, Emails: req.payload.Contact,
		PublicKey: req.jwk, PublicKeyThumbprint: thumbprint, Alg: req.alg,
	}))
	if err != nil {
		return nil, Reply{}, err
	}
	if err := s.deps.Audit.Record(ctx, AuditEntry{
		ProjectID: profile.ProjectID, Actor: profileActor(profile.ID), Client: call.Client,
		Event: auditlog.Event{Type: auditlog.EventTypeCreateAcmeAccount, Metadata: auditlog.CreateAcmeAccountEventMetadata{
			AccountID: account.ID().String(), PublicKeyThumbprint: account.Thumbprint(), Emails: account.Emails(),
		}},
	}); err != nil {
		return nil, Reply{}, err
	}
	return s.accountView(profile.ID, account), s.accountReply(201, profile.ID, account.ID()), nil
}

// checkExternalAccountBinding verifies the inner JWS that binds the new account key to the
// profile's EAB HMAC key (RFC 8555 section 7.3.4).
func (s *Service) checkExternalAccountBinding(ctx context.Context, profile *Profile, applicationID *uuid.UUID, config *EnrollmentConfig, expectedKID, thumbprint string, eab FlattenedJWS) error {
	if config == nil || len(config.EncryptedEABSecret) == 0 {
		return models.ExternalAccountRequired("External account binding is not configured")
	}
	secret, err := s.deps.EABSecrets.DecryptEABSecret(ctx, profile.ProjectID, config.EncryptedEABSecret)
	if err != nil {
		return err
	}
	var header struct {
		Alg string `json:"alg"`
		KID string `json:"kid"`
		URL string `json:"url"`
	}
	rawHeader, err1 := b64.DecodeString(eab.Protected)
	signature, err2 := b64.DecodeString(eab.Signature)
	payload, err3 := b64.DecodeString(eab.Payload)
	if err1 != nil || err2 != nil || err3 != nil || json.Unmarshal(rawHeader, &header) != nil {
		return models.ServerInternal("Failed to verify EAB JWS signature")
	}
	ok, err := verifyHMAC(header.Alg, secret, []byte(eab.Protected+"."+eab.Payload), signature)
	if err != nil {
		return models.ServerInternal("Failed to verify EAB JWS signature")
	}
	if !ok {
		return models.ExternalAccountRequired("Invalid external account binding JWS signature")
	}
	if header.KID != expectedKID {
		return models.ExternalAccountRequired("External account binding KID mismatch")
	}
	if header.URL != s.applicationURL(profile.ID, applicationID, "/new-account") {
		return models.ExternalAccountRequired("External account binding URL mismatch")
	}
	eabThumbprint, err := JWKThumbprint(payload)
	if err != nil || eabThumbprint != thumbprint {
		return models.BadPublicKey("External account binding public key thumbprint or algorithm mismatch")
	}
	return nil
}

// DeactivateAccount answers as deactivated without changing the account, as the TS backend does.
func (s *Service) DeactivateAccount(ctx context.Context, call Call, accountID uuid.UUID) (Reply, error) {
	_, payload, err := s.verifyAccount(ctx, call, &accountID)
	if err != nil {
		return Reply{}, err
	}
	var p deactivateAccountPayload
	if err := decodePayload(payload, &p, false); err != nil {
		return Reply{}, err
	}
	if err := p.validate(); err != nil {
		return Reply{}, err
	}
	if _, err := s.acmeProfile(ctx, call.ProfileID, nil); err != nil {
		return Reply{}, err
	}
	return s.accountReply(200, call.ProfileID, accountID), nil
}

func (s *Service) orderView(profileID uuid.UUID, order *models.Order) *OrderView {
	rec := order.Record()
	view := &OrderView{
		Status: rec.Status, Expires: rec.ExpiresAt, NotBefore: rec.NotBefore, NotAfter: rec.NotAfter,
		Identifiers: []models.Identifier{}, Authorizations: []string{},
		Finalize: s.url(profileID, "/orders/"+rec.ID.String()+"/finalize"),
	}
	for _, auth := range order.Authorizations() {
		view.Identifiers = append(view.Identifiers, auth.Identifier())
		view.Authorizations = append(view.Authorizations, s.url(profileID, "/authorizations/"+auth.ID.String()))
	}
	if rec.Status == models.OrderValid {
		certificate := s.url(profileID, "/orders/"+rec.ID.String()+"/certificate")
		view.Certificate = &certificate
	}
	return view
}

func (s *Service) orderReply(status int, profileID, orderID uuid.UUID) Reply {
	return Reply{Status: status, Location: s.url(profileID, "/orders/"+orderID.String()), Links: []string{s.directoryLink(profileID)}}
}

func (s *Service) CreateOrder(ctx context.Context, call Call) (*OrderView, Reply, error) {
	account, payload, err := s.verifyAccount(ctx, call, nil)
	if err != nil {
		return nil, Reply{}, err
	}
	var p createOrderPayload
	if err := decodePayload(payload, &p, false); err != nil {
		return nil, Reply{}, err
	}
	if err := p.validate(); err != nil {
		return nil, Reply{}, err
	}
	applicationID, err := s.applicationOfAccount(ctx, account)
	if err != nil {
		return nil, Reply{}, err
	}
	profile, err := s.acmeProfile(ctx, call.ProfileID, applicationID)
	if err != nil {
		return nil, Reply{}, err
	}
	skipOwnership := profile.AcmeConfig != nil && profile.AcmeConfig.SkipDNSOwnershipVerification
	if applicationID != nil {
		config, err := s.enabledApplicationConfig(ctx, *applicationID, call.ProfileID)
		if err != nil {
			return nil, Reply{}, err
		}
		skipOwnership = config.SkipDNSOwnershipVerification
	}
	identifiers := p.identifiers()
	if err := models.ValidateIdentifiers(identifiers, models.IdentifierCheck{
		SkipOwnershipVerification: skipOwnership, AllowLocalhost: s.deps.Config.AllowLocalhost,
	}); err != nil {
		return nil, Reply{}, err
	}
	notBefore, err := parseOptionalTime(p.NotBefore)
	if err != nil {
		return nil, Reply{}, err
	}
	notAfter, err := parseOptionalTime(p.NotAfter)
	if err != nil {
		return nil, Reply{}, err
	}
	order, auths, err := models.NewOrder(models.NewOrderInput{
		AccountID: account.ID(), Identifiers: identifiers, NotBefore: notBefore, NotAfter: notAfter,
		SkipOwnershipVerification: skipOwnership, Now: s.deps.Now(),
	}, randomToken)
	if err != nil {
		return nil, Reply{}, err
	}
	if err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		return st.ACME.CreateOrder(ctx, order, auths)
	}); err != nil {
		return nil, Reply{}, err
	}
	audited := make([]auditlog.CreateAcmeOrderEventMetadataIdentifiersItem, 0, len(auths))
	for _, auth := range order.Authorizations() {
		id := auth.Identifier()
		item := auditlog.CreateAcmeOrderEventMetadataIdentifiersItem{Type: string(id.Type), Value: id.Value}
		if auth.Wildcard {
			wildcard := true
			item.Wildcard = &wildcard
		}
		audited = append(audited, item)
	}
	if err := s.deps.Audit.Record(ctx, AuditEntry{
		ProjectID: profile.ProjectID, Actor: accountActor(account.ProfileID(), account.ID()), Client: call.Client,
		Event: auditlog.Event{Type: auditlog.EventTypeCreateAcmeOrder, Metadata: auditlog.CreateAcmeOrderEventMetadata{
			OrderID: order.ID().String(), Identifiers: audited,
		}},
	}); err != nil {
		return nil, Reply{}, err
	}
	return s.orderView(call.ProfileID, order), s.orderReply(201, call.ProfileID, order.ID()), nil
}

// parseOptionalTime accepts what JavaScript's Date parses for ISO 8601 timestamps.
func parseOptionalTime(value *string) (*time.Time, error) {
	if value == nil || *value == "" {
		return nil, nil
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.000Z07:00", "2006-01-02T15:04:05", "2006-01-02"} {
		if t, err := time.Parse(layout, *value); err == nil {
			return &t, nil
		}
	}
	return nil, models.Malformed("Invalid date: %s", *value)
}

func (s *Service) findOrder(ctx context.Context, accountID, orderID uuid.UUID) (*models.Order, error) {
	order, err := s.deps.Store.FindOrder(ctx, accountID, orderID)
	if err != nil {
		return nil, err
	}
	if order == nil {
		return nil, errutil.NotFound("ACME order not found")
	}
	return order, nil
}

// syncOrder settles a processing order from the certificate request its finalization created:
// issued makes it valid, failed makes it invalid, and an attempt abandoned for an hour is undone.
func (s *Service) syncOrder(ctx context.Context, order *models.Order) error {
	if order.Status() != models.OrderProcessing {
		return nil
	}
	rec := order.Record()
	request, err := s.deps.Requests.FindForOrder(ctx, rec.ID, rec.CreatedAt)
	if err != nil {
		return err
	}
	stale := order.StaleProcessing(s.deps.Now())
	abandonedFailed := false
	if request != nil && request.Status == RequestPending && stale {
		if abandonedFailed, err = s.deps.Requests.FailPending(ctx, *request, "Certificate issuance did not complete"); err != nil {
			return err
		}
	}
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		locked, err := st.ACME.LockOrder(ctx, rec.ID)
		if err != nil {
			return err
		}
		if locked == nil {
			return errutil.NotFound("ACME order not found")
		}
		if locked.Status() != models.OrderProcessing {
			return nil
		}
		change, err := orderChangeFor(request, locked.StaleProcessing(s.deps.Now()), abandonedFailed)
		if err != nil || change == nil {
			return err
		}
		return st.ACME.UpdateOrderStatus(ctx, rec.ID, *change)
	})
}

func orderChangeFor(request *CertificateRequest, stale, abandonedFailed bool) (*store.OrderStatusChange, error) {
	if request == nil {
		if !stale {
			return nil, nil
		}
		return &store.OrderStatusChange{Status: models.OrderReady}, nil
	}
	switch request.Status {
	case RequestPending:
		if abandonedFailed {
			return &store.OrderStatusChange{Status: models.OrderInvalid}, nil
		}
		return nil, nil
	case RequestPendingApproval, RequestPendingValidation:
		return nil, nil
	case RequestIssued:
		return &store.OrderStatusChange{Status: models.OrderValid, CertificateID: request.CertificateID}, nil
	case RequestFailed:
		return &store.OrderStatusChange{Status: models.OrderInvalid}, nil
	default:
		return nil, models.ServerInternal("Invalid certificate request status: %s", request.Status)
	}
}

func (s *Service) GetOrder(ctx context.Context, call Call, orderID uuid.UUID) (*OrderView, Reply, error) {
	account, _, err := s.verifyAccount(ctx, call, nil)
	if err != nil {
		return nil, Reply{}, err
	}
	order, err := s.findOrder(ctx, account.ID(), orderID)
	if err != nil {
		return nil, Reply{}, err
	}
	if err := s.syncOrder(ctx, order); err != nil {
		return nil, Reply{}, err
	}
	if order, err = s.findOrder(ctx, account.ID(), orderID); err != nil {
		return nil, Reply{}, err
	}
	return s.orderView(call.ProfileID, order), s.orderReply(200, call.ProfileID, orderID), nil
}

// FinalizeOrder refuses what the TS backend refuses before issuing; issuing itself needs the
// certificate issuance pipeline, which is not ported.
func (s *Service) FinalizeOrder(ctx context.Context, call Call, orderID uuid.UUID) (*OrderView, Reply, error) {
	account, payload, err := s.verifyAccount(ctx, call, nil)
	if err != nil {
		return nil, Reply{}, err
	}
	var p finalizeOrderPayload
	if err := decodePayload(payload, &p, false); err != nil {
		return nil, Reply{}, err
	}
	if err := p.validate(); err != nil {
		return nil, Reply{}, err
	}
	profile, err := s.profile(ctx, call.ProfileID)
	if err != nil {
		return nil, Reply{}, err
	}
	if profile.CaID == nil {
		return nil, Reply{}, errutil.BadRequest("Self-signed certificates are not supported for ACME enrollment")
	}
	applicationID, err := s.applicationOfAccount(ctx, account)
	if err != nil {
		return nil, Reply{}, err
	}
	if applicationID != nil {
		if _, err := s.enabledApplicationConfig(ctx, *applicationID, call.ProfileID); err != nil {
			return nil, Reply{}, err
		}
	}
	order, err := s.findOrder(ctx, account.ID(), orderID)
	if err != nil {
		return nil, Reply{}, err
	}
	switch order.Status() {
	case models.OrderReady:
		// TODO(port): certificates-core — CSR checks and issuance through the profile's CA.
		return nil, Reply{}, errutil.NotImplemented("ACME order finalization is not available yet")
	case models.OrderValid:
		return s.orderView(call.ProfileID, order), s.orderReply(200, call.ProfileID, orderID), nil
	case models.OrderPending, models.OrderProcessing, models.OrderInvalid:
		return nil, Reply{}, models.OrderNotReady("ACME order is not ready")
	default:
		return nil, Reply{}, models.OrderNotReady("ACME order is not ready")
	}
}

func (s *Service) ListOrders(ctx context.Context, call Call, accountID uuid.UUID) ([]string, Reply, error) {
	account, payload, err := s.verifyAccount(ctx, call, &accountID)
	if err != nil {
		return nil, Reply{}, err
	}
	if err := decodePayload(payload, &struct{}{}, true); err != nil {
		return nil, Reply{}, err
	}
	ids, err := s.deps.Store.ListOrderIDs(ctx, account.ID())
	if err != nil {
		return nil, Reply{}, err
	}
	urls := make([]string, 0, len(ids))
	for _, id := range ids {
		urls = append(urls, s.url(call.ProfileID, "/orders/"+id.String()))
	}
	return urls, Reply{Status: 200, Links: []string{s.directoryLink(call.ProfileID)}}, nil
}

// DownloadCertificate returns the leaf then its chain as PEM, with the CRLF line breaks the TS backend writes.
func (s *Service) DownloadCertificate(ctx context.Context, call Call, orderID uuid.UUID) (string, Reply, error) {
	account, _, err := s.verifyAccount(ctx, call, nil)
	if err != nil {
		return "", Reply{}, err
	}
	applicationID, err := s.applicationOfAccount(ctx, account)
	if err != nil {
		return "", Reply{}, err
	}
	profile, err := s.acmeProfile(ctx, call.ProfileID, applicationID)
	if err != nil {
		return "", Reply{}, err
	}
	order, err := s.findOrder(ctx, account.ID(), orderID)
	if err != nil {
		return "", Reply{}, err
	}
	if err := s.syncOrder(ctx, order); err != nil {
		return "", Reply{}, err
	}
	if order, err = s.findOrder(ctx, account.ID(), orderID); err != nil {
		return "", Reply{}, err
	}
	if order.Status() != models.OrderValid {
		return "", Reply{}, models.OrderNotReady("ACME order is not valid")
	}
	certificateID := order.CertificateID()
	if certificateID == nil {
		return "", Reply{}, errutil.NotFound("The certificate for this ACME order no longer exists")
	}
	issued, err := s.deps.Certificates.FindIssued(ctx, profile.ProjectID, *certificateID)
	if err != nil {
		return "", Reply{}, err
	}
	if issued == nil {
		return "", Reply{}, errutil.NotFound("The certificate for this ACME order no longer exists")
	}
	if err := s.deps.Audit.Record(ctx, AuditEntry{
		ProjectID: profile.ProjectID, Actor: accountActor(call.ProfileID, account.ID()), Client: call.Client,
		Event: auditlog.Event{Type: auditlog.EventTypeDownloadAcmeCertificate, Metadata: auditlog.DownloadAcmeCertificateEventMetadata{
			OrderID: orderID.String(), CertificateID: certificateID.String(), CommonName: issued.CommonName, SerialNumber: issued.Serial,
		}},
	}); err != nil {
		return "", Reply{}, err
	}
	leaf := strings.Replace(strings.TrimSpace(issued.LeafPEM), "\n", "\r\n", 1)
	chain := strings.Replace(strings.TrimSpace(issued.ChainPEM), "\n", "\r\n", 1)
	return leaf + "\r\n" + chain + "\r\n", Reply{
		Status: 200, Location: s.url(call.ProfileID, "/orders/"+orderID.String()+"/certificate"), Links: []string{s.directoryLink(call.ProfileID)},
	}, nil
}

func (s *Service) GetAuthorization(ctx context.Context, call Call, authID uuid.UUID) (*AuthorizationView, Reply, error) {
	account, _, err := s.verifyAccount(ctx, call, nil)
	if err != nil {
		return nil, Reply{}, err
	}
	auth, err := s.deps.Store.FindAuthorization(ctx, account.ID(), authID)
	if err != nil {
		return nil, Reply{}, err
	}
	if auth == nil {
		return nil, Reply{}, errutil.NotFound("ACME authorization not found")
	}
	rec := auth.Record()
	view := &AuthorizationView{
		Status: rec.Status, Expires: rec.ExpiresAt, Wildcard: rec.Wildcard,
		Identifier: models.Identifier{Type: rec.IdentifierType, Value: rec.IdentifierValue}, Challenges: []ChallengeView{},
	}
	for _, c := range auth.Challenges() {
		view.Challenges = append(view.Challenges, ChallengeView{Type: c.Type, URL: s.challengeURL(call.ProfileID, authID, c.ID), Status: c.Status, Token: rec.Token})
	}
	return view, Reply{Status: 200, Location: s.url(call.ProfileID, "/authorizations/"+authID.String()), Links: []string{s.directoryLink(call.ProfileID)}}, nil
}

func (s *Service) challengeURL(profileID, authID, challengeID uuid.UUID) string {
	return s.url(profileID, "/authorizations/"+authID.String()+"/challenges/"+challengeID.String())
}

// RespondToChallenge moves a pending challenge to processing and queues its validation.
func (s *Service) RespondToChallenge(ctx context.Context, call Call, authID, challengeID uuid.UUID) (*ChallengeView, Reply, error) {
	account, payload, err := s.verifyAccount(ctx, call, nil)
	if err != nil {
		return nil, Reply{}, err
	}
	if err := decodePayload(payload, &struct{}{}, true); err != nil {
		return nil, Reply{}, err
	}
	applicationID, err := s.applicationOfAccount(ctx, account)
	if err != nil {
		return nil, Reply{}, err
	}
	profile, err := s.acmeProfile(ctx, call.ProfileID, applicationID)
	if err != nil {
		return nil, Reply{}, err
	}
	if applicationID != nil {
		if _, err := s.enabledApplicationConfig(ctx, *applicationID, call.ProfileID); err != nil {
			return nil, Reply{}, err
		}
	}
	found, err := s.deps.Store.FindChallenge(ctx, account.ID(), authID, challengeID)
	if err != nil {
		return nil, Reply{}, err
	}
	if found == nil {
		return nil, Reply{}, errutil.NotFound("ACME challenge not found")
	}
	if err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		target, err := st.ACME.FindChallengeTarget(ctx, challengeID)
		if err != nil {
			return err
		}
		if target == nil {
			return errutil.NotFound("ACME challenge not found")
		}
		if err := target.StartValidation(s.deps.Now()); err != nil {
			return errutil.BadRequest("%s", err.Error())
		}
		return st.ACME.SetChallengeStatus(ctx, challengeID, models.ChallengeProcessing)
	}); err != nil {
		return nil, Reply{}, err
	}
	if err := s.deps.Queue.EnqueueChallengeValidation(ctx, challengeID); err != nil {
		return nil, Reply{}, err
	}
	auth, err := s.deps.Store.FindAuthorization(ctx, account.ID(), authID)
	if err != nil {
		return nil, Reply{}, err
	}
	var challenge *models.Challenge
	for _, c := range auth.Challenges() {
		if c.ID == challengeID {
			challenge = &c
		}
	}
	if challenge == nil {
		return nil, Reply{}, errutil.NotFound("ACME challenge not found")
	}
	if err := s.deps.Audit.Record(ctx, AuditEntry{
		ProjectID: profile.ProjectID, Actor: accountActor(call.ProfileID, account.ID()), Client: call.Client,
		Event: auditlog.Event{Type: auditlog.EventTypeRespondToAcmeChallenge, Metadata: auditlog.RespondToAcmeChallengeEventMetadata{
			ChallengeID: challengeID.String(), Type: string(challenge.Type),
		}},
	}); err != nil {
		return nil, Reply{}, err
	}
	url := s.challengeURL(call.ProfileID, authID, challengeID)
	return &ChallengeView{Type: challenge.Type, URL: url, Status: challenge.Status, Token: auth.Record().Token}, Reply{
		Status: 200, Location: url,
		Links: []string{"<" + s.url(call.ProfileID, "/authorizations/"+authID.String()) + `>;rel="up"`, s.directoryLink(call.ProfileID)},
	}, nil
}
