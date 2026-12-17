import path from "path";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

// Vitest's default sequencer picks one of two orders depending on whether a
// results cache exists: size-descending when it doesn't, and
// failed-first-then-slowest-first when it does. That cache lives at
// `node_modules/.vite/vitest/<hash>/results.json` — inside the very directory
// CI restores from `actions/cache`, keyed on package-lock.json. So the suite
// runs in size order on the first build after a dependency bump, then in a
// frozen duration order for every build after that, and developers get whatever
// their own local cache implies.
//
// These specs share one database and one seeded org, so run order is part of
// their contract; an order that silently changes turns shared-state bugs into
// flakes that reproduce on some builds and not others. Sorting by path is
// deterministic everywhere and costs nothing here: the size heuristic exists to
// pack parallel workers, and this suite is deliberately single-fork with
// `fileParallelism: false`.
class PathSequencer extends BaseSequencer {
  // eslint-disable-next-line class-methods-use-this
  async sort(files: TestSpecification[]) {
    return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
  }
}

// Vitest loads the test environment (and the server it imports) through a plain Vite module runner that, unlike the
// one for test files, does not provide CommonJS globals. src/ reads files relative to __dirname at runtime (the
// OpenAPI spec, the license key, the disposable email list), so define it from import.meta for that environment only:
// test files already get it, and a second declaration there is a syntax error.
const environmentCjsDirname = (): Plugin => ({
  name: "e2e-environment-cjs-dirname",
  transform(code, id) {
    if (this.environment.name !== "__vitest__" || id.includes("/node_modules/") || !/\b__dirname\b/.test(code)) {
      return null;
    }
    return { code: `const __dirname = import.meta.dirname; ${code}`, map: null };
  }
});

export default defineConfig({
  plugins: [environmentCjsDirname()],
  test: {
    globals: true,
    env: {
      NODE_ENV: "test",
      E2E_TEST_ORACLE_DB_19_HOST: process.env.E2E_TEST_ORACLE_DB_19_HOST!,
      E2E_TEST_ORACLE_DB_19_USERNAME: process.env.E2E_TEST_ORACLE_DB_19_USERNAME!,
      E2E_TEST_ORACLE_DB_19_PASSWORD: process.env.E2E_TEST_ORACLE_DB_19_PASSWORD!,
      E2E_TEST_ORACLE_DB_19_DATABASE: process.env.E2E_TEST_ORACLE_DB_19_DATABASE!
    },
    environment: "./e2e-test/vitest-environment-knex.ts",
    include: ["./e2e-test/**/*.spec.ts"],
    // Runs per test file, after the environment is up — see each file for why.
    setupFiles: [
      "./e2e-test/setup/await-test-server.ts",
      "./e2e-test/setup/reset-shared-org-flags.ts",
      "./e2e-test/setup/reset-fakes.ts"
    ],
    sequence: { sequencer: PathSequencer },
    pool: "forks",
    maxWorkers: 1,
    isolate: false,
    fileParallelism: false,

    // The AWS IAM user secret rotation provider and the AWS app connection are replaced by fakes
    // for the whole e2e run, so the secret rotation spec can assert what Infisical hands a
    // rotation provider without reaching AWS. Nothing under src/ knows the fakes exist (see
    // e2e-test/fakes/).
    //
    // Entries match the *import specifier*, which is what keeps this surgical rather than
    // sweeping: "./aws-iam-user-secret/aws-iam-user-secret-rotation-fns" is imported only by
    // secret-rotation-v2-service.ts, and "./aws-connection-fns" only by aws/index.ts. The
    // full-path entry covers the twelve modules that import the connection functions directly,
    // of which secret-sync-maps.ts matters here: it calls getAwsAccountId on every sync
    // creation, which would otherwise be a real STS request that fails slowly and silently.
    //
    // An ordered array rather than an object so the exact @app/… entry is matched before the
    // generic "@app" prefix alias in resolve.alias below.
    alias: [
      // Vite resolves a bare built-in name through node_modules before treating it as a built-in, so with the npm
      // polyfills installed as transitive dependencies, `import { EventEmitter } from "events"` would load the
      // CommonJS polyfill, which has no named EventEmitter export, and every spec would fail to start.
      { find: /^(buffer|events|process|punycode|string_decoder)$/, replacement: "node:$1" },
      {
        find: /^\.\/default-features$/,
        replacement: path.resolve(__dirname, "./e2e-test/fakes/default-features")
      },
      {
        find: "./aws-iam-user-secret/aws-iam-user-secret-rotation-fns",
        replacement: path.resolve(__dirname, "./e2e-test/fakes/aws-iam-user-secret-rotation-fns")
      },
      {
        find: /^@app\/services\/app-connection\/aws\/aws-connection-fns$/,
        replacement: path.resolve(__dirname, "./e2e-test/fakes/aws-connection-fns")
      },
      {
        find: "./aws-connection-fns",
        replacement: path.resolve(__dirname, "./e2e-test/fakes/aws-connection-fns")
      },
      {
        find: /^@app\/lib\/aws\/s3$/,
        replacement: path.resolve(__dirname, "./e2e-test/fakes/s3")
      },
      // Every file under src/ imports this module by exactly this specifier, so one entry swaps it everywhere. A relative
      // import would bypass the fake.
      {
        find: /^@app\/services\/object-storage\/object-storage-default-fns$/,
        replacement: path.resolve(__dirname, "./e2e-test/fakes/object-storage-default-fns")
      },
      // Pass-through wrappers that hand a spec the real job, to run on demand. Only
      // server/routes/index.ts imports these specifiers.
      {
        find: /^@app\/services\/reminder\/reminder-queue$/,
        replacement: path.resolve(__dirname, "./e2e-test/fakes/reminder-queue")
      },
      {
        find: /^@app\/services\/certificate-v3\/certificate-v3-queue$/,
        replacement: path.resolve(__dirname, "./e2e-test/fakes/certificate-v3-queue")
      },
      {
        find: /^@app\/services\/legacy-project-migration\/legacy-project-migration-queue$/,
        replacement: path.resolve(__dirname, "./e2e-test/fakes/legacy-project-migration-queue")
      },
      // Records the secret events so specs can read them, and lets a spec deliver pending events on demand. Only
      // domains.ts imports this specifier.
      {
        find: /^\.\/platform\/events\/ce\/module$/,
        replacement: path.resolve(__dirname, "./e2e-test/fakes/events-module")
      },
      // Only audit-log-stream-outbox-service.ts imports this specifier.
      {
        find: "./audit-log-stream-outbox-constants",
        replacement: path.resolve(__dirname, "./e2e-test/fakes/audit-log-stream-outbox-constants")
      }
    ]
  },
  resolve: {
    alias: {
      "@app": path.resolve(__dirname, "./src"),
      "e2e-test": path.resolve(__dirname, "./e2e-test")
    }
  }
});
