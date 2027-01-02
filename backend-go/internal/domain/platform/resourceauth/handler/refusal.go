package handler

import (
	"errors"

	"github.com/infisical/api/internal/domain/platform/resourceauth/models"
)

func asRefusal(err error) (*models.LoginRefusal, bool) {
	var refusal *models.LoginRefusal
	ok := errors.As(err, &refusal)
	return refusal, ok
}
