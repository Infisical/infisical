package mail

import (
	"errors"
	"net/smtp"
	"strings"
)

// The stdlib smtp.PlainAuth refuses to run on a connection without TLS. The TS backend (nodemailer)
// sends credentials whenever they are configured, which self-hosted relays on a private network
// rely on, so PLAIN and LOGIN are implemented here without that check.

type plainAuth struct{ username, password string }

func (a *plainAuth) Start(*smtp.ServerInfo) (mechanism string, initialResponse []byte, err error) {
	return "PLAIN", []byte("\x00" + a.username + "\x00" + a.password), nil
}

func (a *plainAuth) Next(_ []byte, more bool) ([]byte, error) {
	if more {
		return nil, errors.New("unexpected server challenge")
	}
	return nil, nil
}

type loginAuth struct{ username, password string }

func (a *loginAuth) Start(*smtp.ServerInfo) (mechanism string, initialResponse []byte, err error) {
	return "LOGIN", nil, nil
}

func (a *loginAuth) Next(fromServer []byte, more bool) ([]byte, error) {
	if !more {
		return nil, nil
	}
	if strings.HasPrefix(strings.ToLower(string(fromServer)), "username") {
		return []byte(a.username), nil
	}
	return []byte(a.password), nil
}

// xoauth2Auth is the SASL XOAUTH2 mechanism used by Gmail and Office 365.
type xoauth2Auth struct{ username, token string }

func (a *xoauth2Auth) Start(*smtp.ServerInfo) (mechanism string, initialResponse []byte, err error) {
	return "XOAUTH2", []byte("user=" + a.username + "\x01auth=Bearer " + a.token + "\x01\x01"), nil
}

// On a refused token the server sends a challenge holding the error; an empty reply makes it answer
// with the final failure code.
func (a *xoauth2Auth) Next(_ []byte, more bool) ([]byte, error) {
	if more {
		return []byte{}, nil
	}
	return nil, nil
}
