package awspca_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	"github.com/aws/aws-sdk-go-v2/credentials"

	"github.com/infisical/api/internal/domain/certificates/externalca/awspca"
	appconnmodels "github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const arn = "arn:aws:acm-pca:us-east-1:111111111111:certificate-authority/abc"

func checker(endpoint string, configErr error) (awspca.Checker, *appconnmodels.ProjectType) {
	var projectType appconnmodels.ProjectType
	return awspca.Checker{
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Config: func(_ context.Context, conn *appconnmodels.Revealed, region string) (aws.Config, error) {
			projectType = conn.ProjectType
			if configErr != nil {
				return aws.Config{}, configErr
			}
			return aws.Config{
				Region: region, BaseEndpoint: aws.String(endpoint),
				Credentials: credentials.NewStaticCredentialsProvider("id", "secret", ""),
				Retryer:     func() aws.Retryer { return aws.NopRetryer{} },
			}, nil
		},
	}, &projectType
}

func awsAnswer(status int, errorType, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/x-amz-json-1.1")
		if errorType != "" {
			w.Header().Set("X-Amzn-Errortype", errorType)
		}
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
}

func TestAssertActive(t *testing.T) {
	cases := []struct {
		name    string
		answer  http.HandlerFunc
		status  int
		message string
	}{
		{name: "active", answer: awsAnswer(200, "", `{"CertificateAuthority":{"Status":"ACTIVE"}}`)},
		{
			name: "disabled", answer: awsAnswer(200, "", `{"CertificateAuthority":{"Status":"DISABLED"}}`), status: 400,
			message: "AWS Private CA '" + arn + "' is not ACTIVE (current status: DISABLED)",
		},
		{
			name: "no status", answer: awsAnswer(200, "", `{}`), status: 400,
			message: "AWS Private CA '" + arn + "' is not ACTIVE (current status: unknown)",
		},
		{
			name: "not found", answer: awsAnswer(400, "ResourceNotFoundException", `{"message":"nope"}`), status: 400,
			message: "AWS Private CA has no certificate authority '" + arn + "' in region 'us-east-1'. Check the ARN and the region.",
		},
		{
			name: "access denied", answer: awsAnswer(400, "AccessDeniedException", `{"message":"no"}`), status: 400,
			message: "AWS refused the AWS connection's credentials while checking certificate authority '" + arn + "' (AccessDeniedException). Check that the credentials are valid, that Infisical can assume the connection's role, and that it can call acm-pca:DescribeCertificateAuthority in region 'us-east-1'.",
		},
		{
			name: "other client error", answer: awsAnswer(400, "InvalidArnException", `{"message":"bad"}`), status: 400,
			message: "Could not check certificate authority '" + arn + "' with AWS Private CA in region 'us-east-1' (InvalidArnException). Check the ARN, the region and the AWS connection, then try again.",
		},
		{
			name: "throttled", answer: awsAnswer(400, "ThrottlingException", `{"message":"slow down"}`), status: 500,
			message: "AWS Private CA did not answer Infisical's check (ThrottlingException). This is a temporary problem on AWS's side, not your configuration. Try again shortly.",
		},
		{
			name: "AWS fault", answer: awsAnswer(503, "ServiceUnavailable", `{"message":"down"}`), status: 500,
			message: "AWS Private CA did not answer Infisical's check (ServiceUnavailable). This is a temporary problem on AWS's side, not your configuration. Try again shortly.",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(tc.answer)
			defer srv.Close()
			c, projectType := checker(srv.URL, nil)
			err := c.AssertActive(t.Context(), &appconnmodels.Revealed{}, arn, "us-east-1")
			if *projectType != "cert-manager" {
				t.Fatalf("role assumed for project type %q", *projectType)
			}
			if tc.status == 0 {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			wantError(t, err, tc.status, tc.message)
		})
	}
}

func TestAssertActiveBeforeReachingAWS(t *testing.T) {
	refused := errutil.BadRequest("STS endpoint must use HTTPS")
	c, _ := checker("", refused)
	wantError(t, c.AssertActive(t.Context(), &appconnmodels.Revealed{}, arn, "us-east-1"), 400, "STS endpoint must use HTTPS")

	c, _ = checker("", &v4.SigningError{Err: errors.New("failed to retrieve credentials")})
	wantError(t, c.AssertActive(t.Context(), &appconnmodels.Revealed{}, arn, "us-east-1"), 400,
		"Infisical could not load its own AWS credentials to assume the AWS connection's role. Ask your instance administrator to check the AWS credentials Infisical runs with (INF_APP_CONNECTION_AWS_ACCESS_KEY_ID and INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY, or its AWS role or session) and set or refresh them, then try again.")

	srv := httptest.NewServer(http.NotFoundHandler())
	closed := srv.URL
	srv.Close()
	c, _ = checker(closed, nil)
	wantError(t, c.AssertActive(t.Context(), &appconnmodels.Revealed{}, arn, "us-east-1"), 500,
		"Infisical could not reach AWS Private CA (ECONNREFUSED). This is usually temporary. Try again shortly, and if it keeps failing, ask your instance administrator to check that Infisical can reach AWS, and the connection's STS endpoint if it sets one.")
}

func wantError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) {
		t.Fatalf("want errutil.Error %d, got %v", status, err)
	}
	if e.Status != status || e.Message != message {
		t.Fatalf("got %d %q, want %d %q", e.Status, e.Message, status, message)
	}
}
