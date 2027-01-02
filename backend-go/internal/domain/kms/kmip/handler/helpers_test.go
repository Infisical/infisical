package handler_test

import "github.com/infisical/api/internal/domain/kms/kmip/models"

func listQuery(projectID string) models.ClientListQuery {
	return models.ClientListQuery{ProjectID: projectID, Limit: 100}
}
