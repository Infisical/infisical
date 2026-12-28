package azure

// The Microsoft Teams app every harness stack is configured with: the bootstrap writes it
// to the instance's admin config, since Teams has no env fallback. Every tenant on a stack
// shares it, so a test tells its posts apart by the channel ids it made up.
const (
	TeamsAppID        = "6f0e9a4c-2b7d-4c3e-8a51-0d9c1b2e3f40"
	TeamsClientSecret = "harness-teams-secret"
	TeamsBotID        = "a3c1f7d2-5e84-4b69-9f10-7c2d8e4b6a11"
)
