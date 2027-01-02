// Package cryptoerr builds the error the TS backend calls CryptographyError,
// which its error handler answers with a 400.
package cryptoerr

import (
	"net/http"

	"github.com/infisical/api/internal/platform/errutil"
)

const Name = "CryptographyError"

func New(message string) *errutil.Error {
	return &errutil.Error{Name: Name, Status: http.StatusBadRequest, Message: message}
}

func Wrap(message string, err error) *errutil.Error {
	return New(message).WithErr(err)
}
