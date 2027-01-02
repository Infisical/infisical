package service

import (
	"fmt"
	"slices"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
)

func chunks[T any](items []T, size int) [][]T {
	out := make([][]T, 0, (len(items)+size-1)/size)
	for chunk := range slices.Chunk(items, size) {
		out = append(out, chunk)
	}
	return out
}
func numbered(label string, n int) string { return fmt.Sprintf("%s %d", label, n) }
func recipientBatches(config Config, recipients []Recipient) [][]Recipient {
	if config["sendOneEmailToAllRecipients"] == true {
		return chunks(recipients, models.MaxRecipientsPerMessage)
	}
	return chunks(recipients, 1)
}
