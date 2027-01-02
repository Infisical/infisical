// Package service answers Microsoft certificate autoenrollment: MS-XCEP policy requests (CEP) and WS-Trust
// security token requests (CES) from Windows clients enrolling through a PKI application's profile.
package service

import (
	"context"
	"log/slog"
	"net/http"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Enrollments answers whether Microsoft autoenrollment is turned on for a profile in an application: the
// application's profile binding carries an autoenrollment configuration and the profile has a CA.
type Enrollments interface {
	Enabled(ctx context.Context, applicationID, profileID uuid.UUID) (bool, error)
}

type Deps struct {
	Enrollments Enrollments
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

const (
	nsSOAP       = "http://www.w3.org/2003/05/soap-envelope"
	nsAddressing = "http://www.w3.org/2005/08/addressing"
	faultAction  = nsAddressing + "/soap/fault"

	notEnabledMessage = "Microsoft Autoenrollment is not turned on for this profile in the application."
)

var xmlEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;")

// fault is the SOAP 1.2 Receiver fault Windows clients show to the user, byte for byte what the TS backend sends.
func fault(status int, message string) *Response {
	return &Response{StatusCode: status, Headers: map[string]string{}, Body: `<s:Envelope xmlns:s="` + nsSOAP + `" xmlns:a="` + nsAddressing +
		`"><s:Header><a:Action s:mustUnderstand="1">` + faultAction + `</a:Action></s:Header><s:Body><s:Fault><s:Code><s:Value>s:Receiver</s:Value></s:Code>` +
		`<s:Reason><s:Text xml:lang="en-US">` + xmlEscaper.Replace(message) + `</s:Text></s:Reason></s:Fault></s:Body></s:Envelope>`}
}

// notEnabled answers a request for a profile without autoenrollment before any authentication, as TS does.
func (s *Service) notEnabled(ctx context.Context, req Request) (*Response, error) {
	enabled, err := s.deps.Enrollments.Enabled(ctx, req.ApplicationID, req.ProfileID)
	if err != nil {
		return nil, err
	}
	if !enabled {
		return fault(http.StatusNotFound, notEnabledMessage), nil
	}
	return nil, nil
}

// Request is one SOAP call, authenticated by the client's Authorization header.
type Request struct {
	ApplicationID uuid.UUID
	ProfileID     uuid.UUID
	Authorization string
	Body          string
	ClientIP      string
}

// Response is the SOAP envelope and status the client receives, including SOAP faults.
type Response struct {
	StatusCode int
	Headers    map[string]string
	Body       string
}

// TODO(port): certificates-core — Kerberos (SPNEGO with the configured keytab) authentication, channel binding,
// the directory lookup, the XCEP policy, WS-Trust enrollment and issuance through the profile
// (microsoft-autoenrollment-service.ts) are not ported.

func (s *Service) Policies(ctx context.Context, req Request) (*Response, error) {
	if res, err := s.notEnabled(ctx, req); res != nil || err != nil {
		return res, err
	}
	return nil, errutil.NotImplemented("Microsoft autoenrollment policy requests are not available yet")
}

func (s *Service) RequestSecurityToken(ctx context.Context, req Request) (*Response, error) {
	if res, err := s.notEnabled(ctx, req); res != nil || err != nil {
		return res, err
	}
	return nil, errutil.NotImplemented("Microsoft autoenrollment certificate requests are not available yet")
}
