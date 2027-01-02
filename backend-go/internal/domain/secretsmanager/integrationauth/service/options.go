package service

// Option is one entry of the native integration catalog. Nil fields are absent from the response.
type Option struct {
	Name        string
	Slug        string
	SyncSlug    *string
	ClientSlug  *string
	Image       string
	IsAvailable bool
	Type        string
	ClientID    *string
}

func literal(s string) *string { return &s }

// configured is absent when the instance leaves the setting unset.
func configured(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// Options lists the native integrations in the order of the TS catalog.
func (s *Service) Options() []Option {
	c := s.deps.Clients
	none := literal("")
	return []Option{
		{Name: "Heroku", Slug: "heroku", Image: "Heroku.png", IsAvailable: true, Type: "oauth", ClientID: configured(c.HerokuID)},
		{Name: "Vercel", Slug: "vercel", Image: "Vercel.png", IsAvailable: true, Type: "oauth", ClientID: none, ClientSlug: configured(c.VercelSlug)},
		{Name: "Netlify", Slug: "netlify", Image: "Netlify.png", IsAvailable: true, Type: "oauth", ClientID: configured(c.NetlifyID)},
		{Name: "GitHub", Slug: "github", Image: "GitHub.png", IsAvailable: true, Type: "oauth", ClientID: configured(c.GitHubID), ClientSlug: configured(c.GitHubAppSlug)},
		{Name: "Render", Slug: "render", Image: "Render.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Railway", Slug: "railway", Image: "Railway.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Fly.io", Slug: "flyio", Image: "Flyio.svg", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "AWS Parameter Store", Slug: "aws-parameter-store", Image: "Amazon Web Services.png", IsAvailable: true, Type: "custom", ClientID: none},
		{Name: "Laravel Forge", Slug: "laravel-forge", Image: "Laravel Forge.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "AWS Secrets Manager", Slug: "aws-secret-manager", SyncSlug: literal("aws-secrets-manager"), Image: "Amazon Web Services.png", IsAvailable: true, Type: "custom", ClientID: none},
		{Name: "Azure Key Vault", Slug: "azure-key-vault", Image: "Microsoft Azure.png", IsAvailable: true, Type: "oauth", ClientID: configured(c.AzureID)},
		{Name: "Azure App Configuration", Slug: "azure-app-configuration", Image: "Microsoft Azure.png", IsAvailable: true, Type: "oauth", ClientID: configured(c.AzureID)},
		{Name: "CircleCI", Slug: "circleci", Image: "CircleCI.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Databricks", Slug: "databricks", Image: "Databricks.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "GitLab", Slug: "gitlab", Image: "GitLab.png", IsAvailable: true, Type: "custom", ClientID: configured(c.GitLabID)},
		// The TS catalog misspells clientId for this entry, so the response has no clientId key.
		{Name: "Terraform Cloud", Slug: "terraform-cloud", Image: "Terraform Cloud.png", IsAvailable: true, Type: "pat"},
		{Name: "Travis CI", Slug: "travisci", SyncSlug: literal("travis-ci"), Image: "Travis CI.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "TeamCity", Slug: "teamcity", Image: "TeamCity.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Supabase", Slug: "supabase", Image: "Supabase.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Checkly", Slug: "checkly", Image: "Checkly.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Qovery", Slug: "qovery", Image: "Qovery.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "HashiCorp Vault", Slug: "hashicorp-vault", Image: "Vault.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "GCP Secret Manager", Slug: "gcp-secret-manager", Image: "Google Cloud Platform.png", IsAvailable: true, Type: "oauth", ClientID: configured(c.GCPSecretManagerID)},
		{Name: "Cloudflare Pages", Slug: "cloudflare-pages", Image: "Cloudflare.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Cloudflare Workers", Slug: "cloudflare-workers", Image: "Cloudflare.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Bitbucket", Slug: "bitbucket", Image: "Bitbucket.png", IsAvailable: true, Type: "oauth", ClientID: configured(c.BitbucketID)},
		{Name: "Codefresh", Slug: "codefresh", Image: "Codefresh.png", IsAvailable: false, Type: "pat", ClientID: none},
		{Name: "Windmill", Slug: "windmill", Image: "Windmill.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Digital Ocean App Platform", Slug: "digital-ocean-app-platform", Image: "Digital Ocean.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Cloud 66", Slug: "cloud-66", Image: "Cloud 66.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Northflank", Slug: "northflank", Image: "Northflank.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Hasura Cloud", Slug: "hasura-cloud", Image: "Hasura.svg", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Rundeck", Slug: "rundeck", Image: "Rundeck.svg", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Azure DevOps", Slug: "azure-devops", Image: "Microsoft Azure.png", IsAvailable: true, Type: "pat", ClientID: none},
		{Name: "Octopus Deploy", Slug: "octopus-deploy", Image: "Octopus Deploy.png", IsAvailable: true, Type: "sat", ClientID: none},
	}
}
