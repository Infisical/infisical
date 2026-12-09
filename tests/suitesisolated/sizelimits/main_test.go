package sizelimits_test

import (
	"strconv"
	"testing"

	"github.com/Infisical/infisical/tests/harness"
)

// The limits are instance-wide environment and apply only in enforce mode, so the package
// gets an instance of its own. They are small so a folder can be filled in a few requests.
const (
	valueMax  = 1000
	folderMax = 5000
)

func TestMain(m *testing.M) {
	harness.Main(m, harness.Isolated,
		harness.WithInfisicalEnv("SECRET_SIZE_LIMIT_MODE", "enforce"),
		harness.WithInfisicalEnv("SECRET_VALUE_MAX_BYTES", strconv.Itoa(valueMax)),
		harness.WithInfisicalEnv("SECRET_FOLDER_MAX_BYTES", strconv.Itoa(folderMax)),
	)
}
