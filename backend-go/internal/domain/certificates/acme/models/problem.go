package models

import "fmt"

// ProblemType is an RFC 8555 section 6.7 error type, sent as urn:ietf:params:acme:error:<type>.
type ProblemType string

const (
	ProblemAccountDoesNotExist     ProblemType = "accountDoesNotExist"
	ProblemBadCSR                  ProblemType = "badCSR"
	ProblemBadNonce                ProblemType = "badNonce"
	ProblemBadPublicKey            ProblemType = "badPublicKey"
	ProblemBadSignatureAlgorithm   ProblemType = "badSignatureAlgorithm"
	ProblemConnection              ProblemType = "connection"
	ProblemDNS                     ProblemType = "dns"
	ProblemExternalAccountRequired ProblemType = "externalAccountRequired"
	ProblemIncorrectResponse       ProblemType = "incorrectResponse"
	ProblemMalformed               ProblemType = "malformed"
	ProblemOrderNotReady           ProblemType = "orderNotReady"
	ProblemServerInternal          ProblemType = "serverInternal"
	ProblemUnauthorized            ProblemType = "unauthorized"
	ProblemUnsupportedIdentifier   ProblemType = "unsupportedIdentifier"
)

// Problem is an ACME error. Name is the TS error class name clients see in the "error" field.
type Problem struct {
	Name   string
	Type   ProblemType
	Status int
	Detail string
	Err    error
}

func (p *Problem) Error() string {
	if p.Err != nil {
		return p.Detail + ": " + p.Err.Error()
	}
	return p.Detail
}

func (p *Problem) Unwrap() error { return p.Err }

// URN is the problem type as sent on the wire.
func (p *Problem) URN() string { return "urn:ietf:params:acme:error:" + string(p.Type) }

func problem(name string, t ProblemType, status int, format string, args []any) *Problem {
	return &Problem{Name: name, Type: t, Status: status, Detail: fmt.Sprintf(format, args...)}
}

func Malformed(format string, args ...any) *Problem {
	return problem("AcmeMalformedError", ProblemMalformed, 400, format, args)
}

func Unauthorized(format string, args ...any) *Problem {
	return problem("AcmeUnauthorizedError", ProblemUnauthorized, 403, format, args)
}

func AccountDoesNotExist(format string, args ...any) *Problem {
	return problem("AcmeAccountDoesNotExistError", ProblemAccountDoesNotExist, 404, format, args)
}

func BadNonce(format string, args ...any) *Problem {
	return problem("AcmeBadNonceError", ProblemBadNonce, 400, format, args)
}

func BadSignatureAlgorithm(format string, args ...any) *Problem {
	return problem("AcmeBadSignatureAlgorithmError", ProblemBadSignatureAlgorithm, 401, format, args)
}

func BadPublicKey(format string, args ...any) *Problem {
	return problem("AcmeBadPublicKeyError", ProblemBadPublicKey, 400, format, args)
}

// BadCSR is AcmeBadCSRError, the class the TS finalize flow throws.
func BadCSR(format string, args ...any) *Problem {
	return problem("AcmeBadCSRError", ProblemBadCSR, 400, format, args)
}

func ServerInternal(format string, args ...any) *Problem {
	return problem("AcmeServerInternalError", ProblemServerInternal, 500, format, args)
}

func UnsupportedIdentifier(format string, args ...any) *Problem {
	return problem("AcmeUnsupportedIdentifierError", ProblemUnsupportedIdentifier, 400, format, args)
}

func IncorrectResponse(format string, args ...any) *Problem {
	return problem("AcmeIncorrectResponseError", ProblemIncorrectResponse, 400, format, args)
}

func ConnectionError(format string, args ...any) *Problem {
	return problem("AcmeConnectionError", ProblemConnection, 400, format, args)
}

func DNSFailure() *Problem {
	return problem("AcmeDnsFailureError", ProblemDNS, 400, "Hostname could not be resolved (DNS failure)", nil)
}

func OrderNotReady(format string, args ...any) *Problem {
	return problem("AcmeOrderNotReadyError", ProblemOrderNotReady, 400, format, args)
}

func ExternalAccountRequired(format string, args ...any) *Problem {
	return problem("AcmeExternalAccountRequiredError", ProblemExternalAccountRequired, 400, format, args)
}
