# The module pins go 1.27, which GOTOOLCHAIN=auto fetches. A bare `gofmt` on PATH is
# whatever Go is installed system-wide and will reject generic methods, so always use
# the toolchain's own.
GOFMT := $(shell go env GOROOT)/bin/gofmt

# Where `generate-client` reads the spec from. Left empty, it is built from the backend's
# route definitions (`npm run generate:openapi-spec` in backend/), which needs
# backend/node_modules but no running Infisical. Set it to a file or a URL to use another,
# such as http://localhost:8080/api/docs/json on the dev stack.
INFISICAL_OPENAPI_SPEC ?=

.PHONY: fmt lint test test-unit test-docker test-suites test-isolated test-harness test-all up down status generate-client

# The API client (clients/api) is its own Go module, so ./... leaves it out; every target
# below names it as well. gofmt walks folders rather than modules, so it is given the
# package folders of both.
CLIENT = github.com/Infisical/infisical/tests/clients/api
GO_DIRS = $$(go list -f '{{.Dir}}' ./... $(CLIENT))

fmt:
	$(GOFMT) -w $(GO_DIRS)

lint:
	@out="$$($(GOFMT) -l $(GO_DIRS))"; \
	if [ -n "$$out" ]; then echo "gofmt needed:"; echo "$$out"; exit 1; fi
	go vet ./... $(CLIENT)
	go tool staticcheck ./... $(CLIENT)

# Unit tests only: no Docker, no containers, runs in under a second.
#
# Everything except the suites and the harness tests, which need a stack. Derived rather than listed,
# because a hand-written list silently stops covering a package the day someone adds
# one -- which is exactly what happened when fixture/, provider/ and stub/ appeared.
test-unit:
	go test $$(go list ./... | grep -vE '/(suites|suitesisolated|harnesstest)/') $(CLIENT) -count=1

test: lint test-unit

# Container tests for the infra layer. These create their own per-test containers and
# do not touch the shared stack.
test-docker:
	INFRA_DOCKER_TESTS=1 go test ./infra/... -count=1

# Bring the stack up, run the suites, and always take it down again.
#
# `trap ... EXIT` rather than a follow-up line, because a make recipe stops at the
# first failing command: without it a red run would leave the stack up and the next
# `up` would silently adopt it. The trap fires on Ctrl-C too, so an interrupted run
# still cleans up.
#
# `up` runs inside the recipe rather than as a prerequisite, so the trap is already
# installed when it starts and a stack that fails halfway through booting is torn
# down too.
#
# The recipe's exit status is still that of whichever command failed.
# Separate targets so a red line says which thing broke. `test-suites` failing means
# Infisical is broken; `test-harness` failing means the harness is. One target running
# both would report them the same way.
test-suites:  PKGS = ./suites/...
test-harness: PKGS = ./harnesstest/shared/...

# go test starts packages in the order it is given them, -p at a time, so the longest
# go first. Left to alphabetical order they start last and run on alone at the end of
# the run. Order only: a package listed here runs only when PKGS selects it, and every
# package PKGS selects runs once. Add a package when it becomes one of the longest.
SLOW_SUITES = \
	./suites/pki/syncs \
	./suites/pki/externalca \
	./suites/pki/scep \
	./suites/pki/acme \
	./suites/pki/certificates

# Extra `go test` flags, such as `-run` or `-skip`.
TEST_FLAGS ?=

# The package list is built before `up`, so a SLOW_SUITES entry that no longer exists
# fails the run before the stack boots.
test-suites test-harness:
	@trap '$(MAKE) --no-print-directory down' EXIT; \
	pkgs=$$(go list $(SLOW_SUITES) $(PKGS) | grep -xF "$$(go list $(PKGS))") && \
	go run ./cmd/inf up && go test $$pkgs -count=1 $(TEST_FLAGS)

# Packages on harness.Isolated, which each boot their own Postgres, Redis and Infisical.
# `-p 1` runs one package at a time, and each removes its containers and volumes before
# the next starts, so at most one isolated stack exists. No `inf up`: these packages do
# not use the shared stack, and fakenet is started by the first package that needs it.
# A layout test in ./harness keeps every isolated package under these two roots.
ISOLATED_PKGS ?= ./suitesisolated/... ./harnesstest/isolated/...

test-isolated:
	@trap '$(MAKE) --no-print-directory down' EXIT; \
	go test -p 1 $(ISOLATED_PKGS) -count=1 $(TEST_FLAGS)

# The shared suites and harness tests, then the isolated ones. The isolated run goes
# ahead when the shared one fails, so one red run does not hide the other.
test-all:
	@status=0; \
	$(MAKE) --no-print-directory test-suites || status=$$?; \
	$(MAKE) --no-print-directory test-harness || status=$$?; \
	$(MAKE) --no-print-directory test-isolated || status=$$?; \
	exit $$status

up:
	go run ./cmd/inf up

down:
	go run ./cmd/inf down

status:
	go run ./cmd/inf status

# Generate the API client from this checkout's backend (see INFISICAL_OPENAPI_SPEC). An
# instance used instead must be NON-PRODUCTION: the full spec is gated on
# `NODE_ENV != "production"`, so the harness's own container serves the partial one and
# regenerating against it silently drops operations.
generate-client:
	@spec="$(INFISICAL_OPENAPI_SPEC)"; \
	if [ -z "$$spec" ]; then \
		spec="$$(mktemp -d)/openapi-spec.json"; \
		npm --prefix ../backend run --silent generate:openapi-spec -- "$$spec" || exit 1; \
	fi; \
	go tool oapi-codegen -config clients/api/oapi-codegen.yaml "$$spec"

