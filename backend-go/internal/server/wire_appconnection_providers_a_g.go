package server

// Providers A-G of the app connection registry. Each package registers itself from init().
import (
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/anthropic"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/devin"
	_ "github.com/infisical/api/internal/domain/platform/appconnection/providers/fireworks"
)
