package handler

import (
	"errors"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
)

func asRefusal(err error) (*models.LoginRefusalError, bool) {
	var refusal *models.LoginRefusalError
	ok := errors.As(err, &refusal)
	return refusal, ok
}
