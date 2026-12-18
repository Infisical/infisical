import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";

import { ReleaseImpact, ReleaseIndex } from "./schema.js";
import { validateUpgradeImpactData } from "./validate.js";

const makeRelease = (overrides: Partial<ReleaseImpact> = {}): ReleaseImpact => {
  const version = overrides.version ?? "v1.2.3";
  const previousTag = overrides.previousTag ?? "v1.2.2";

  return {
    version,
    releasedAt: "2026-04-29T00:00:00.000Z",
    sourceTag: version,
    previousTag,
    impactLevel: "medium",
    summary: "Self-hosted upgrade impact was detected.",
    requiresDbMigration: true,
    breakingChanges: [],
    dbSchemaChanges: [
      {
        title: "Database schema migrations are included",
        description: "This release includes a database migration.",
        action: "Back up the database before upgrading.",
        confidence: "high",
        evidence: [
          {
            type: "file",
            ref: "backend/src/db/migrations/20260429000000_example.ts",
            path: "backend/src/db/migrations/20260429000000_example.ts"
          }
        ]
      }
    ],
    configChanges: [],
    deploymentNotes: [],
    knownIssues: [],
    generatedBy: {
      generator: "@infisical/upgrade-impact",
      generatorVersion: "1",
      model: "test",
      generatedAt: "2026-04-29T00:00:00.000Z",
      sourceRange: {
        from: previousTag,
        to: version
      }
    },
    ...overrides
  };
};

const makeIndex = (versions: ReleaseIndex["versions"]): ReleaseIndex => ({
  schemaVersion: 1,
  generatedAt: "2026-04-29T00:00:00.000Z",
  versions
});

const writeFixture = async ({
  index,
  releases,
  invalidJsonFiles = []
}: {
  index: ReleaseIndex;
  releases: { fileName: string; release: ReleaseImpact }[];
  invalidJsonFiles?: { relativePath: string; content: string }[];
}) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "upgrade-impact-"));
  const releasesDir = path.join(dataDir, "releases");

  await fs.mkdir(releasesDir, { recursive: true });
  await fs.writeFile(path.join(dataDir, "index.yaml"), stringify(index));

  for (const { fileName, release } of releases) {
    await fs.writeFile(path.join(releasesDir, fileName), stringify(release));
  }

  for (const { relativePath, content } of invalidJsonFiles) {
    await fs.writeFile(path.join(dataDir, relativePath), content);
  }

  return dataDir;
};

type ValidationCase = {
  name: string;
  index: ReleaseIndex;
  releases: { fileName: string; release: ReleaseImpact }[];
  invalidJsonFiles?: { relativePath: string; content: string }[];
  expectedErrors: string[];
};

const validRelease = makeRelease();

const validationCases: ValidationCase[] = [
  {
    name: "accepts a valid indexed release file",
    index: makeIndex([
      {
        version: validRelease.version,
        releasedAt: validRelease.releasedAt,
        file: `releases/${validRelease.version}.yaml`
      }
    ]),
    releases: [{ fileName: `${validRelease.version}.yaml`, release: validRelease }],
    expectedErrors: []
  },
  {
    name: "tolerates a release file missing from the index",
    index: makeIndex([]),
    releases: [{ fileName: `${validRelease.version}.yaml`, release: validRelease }],
    expectedErrors: []
  },
  {
    name: "rejects an impact entry without evidence",
    index: makeIndex([
      {
        version: validRelease.version,
        releasedAt: validRelease.releasedAt,
        file: `releases/${validRelease.version}.yaml`
      }
    ]),
    releases: [
      {
        fileName: `${validRelease.version}.yaml`,
        release: makeRelease({
          dbSchemaChanges: [
            {
              title: "Database schema migrations are included",
              description: "This release includes a database migration.",
              action: "Back up the database before upgrading.",
              confidence: "high",
              evidence: []
            }
          ]
        })
      }
    ],
    expectedErrors: [`${validRelease.version}.yaml failed schema validation`]
  },
  {
    name: "reports invalid release YAML without aborting validation",
    index: makeIndex([
      {
        version: validRelease.version,
        releasedAt: validRelease.releasedAt,
        file: `releases/${validRelease.version}.yaml`
      }
    ]),
    releases: [],
    invalidJsonFiles: [
      {
        relativePath: `releases/${validRelease.version}.yaml`,
        content: "a: ["
      }
    ],
    expectedErrors: [`${validRelease.version}.yaml contains invalid YAML`]
  },
  {
    name: "rejects duplicate evidence within an impact entry",
    index: makeIndex([
      {
        version: validRelease.version,
        releasedAt: validRelease.releasedAt,
        file: `releases/${validRelease.version}.yaml`
      }
    ]),
    releases: [
      {
        fileName: `${validRelease.version}.yaml`,
        release: makeRelease({
          dbSchemaChanges: [
            {
              title: "Database schema migrations are included",
              description: "This release includes a database migration.",
              action: "Back up the database before upgrading.",
              confidence: "high",
              evidence: [
                {
                  type: "file",
                  ref: "backend/src/db/migrations/20260429000000_example.ts",
                  path: "backend/src/db/migrations/20260429000000_example.ts"
                },
                {
                  type: "file",
                  ref: "backend/src/db/migrations/20260429000000_example.ts",
                  path: "backend/src/db/migrations/20260429000000_example.ts"
                }
              ]
            }
          ]
        })
      }
    ],
    expectedErrors: [`${validRelease.version}.yaml repeats evidence file:backend/src/db/migrations/20260429000000_example.ts`]
  },
  {
    name: "rejects duplicate impact entry titles",
    index: makeIndex([
      {
        version: validRelease.version,
        releasedAt: validRelease.releasedAt,
        file: `releases/${validRelease.version}.yaml`
      }
    ]),
    releases: [
      {
        fileName: `${validRelease.version}.yaml`,
        release: makeRelease({
          breakingChanges: [
            {
              title: "Database schema migrations are included",
              description: "The same impact is reported in another section.",
              action: "Keep only one entry for this impact.",
              confidence: "medium",
              evidence: [
                {
                  type: "file",
                  ref: "backend/src/db/migrations/20260429000000_example.ts",
                  path: "backend/src/db/migrations/20260429000000_example.ts"
                }
              ]
            }
          ]
        })
      }
    ],
    expectedErrors: [`${validRelease.version}.yaml repeats impact entry title "Database schema migrations are included"`]
  },
  {
    name: "accepts repeated titles in a release built from fragments",
    index: makeIndex([
      {
        version: validRelease.version,
        releasedAt: validRelease.releasedAt,
        file: `releases/${validRelease.version}.yaml`
      }
    ]),
    releases: [
      {
        fileName: `${validRelease.version}.yaml`,
        release: makeRelease({
          generatedBy: { ...validRelease.generatedBy, model: "fragments" },
          configChanges: validRelease.dbSchemaChanges
        })
      }
    ],
    expectedErrors: []
  },
  {
    name: "rejects unclear operator actions",
    index: makeIndex([
      {
        version: validRelease.version,
        releasedAt: validRelease.releasedAt,
        file: `releases/${validRelease.version}.yaml`
      }
    ]),
    releases: [
      {
        fileName: `${validRelease.version}.yaml`,
        release: makeRelease({
          dbSchemaChanges: [
            {
              title: "Database schema migrations are included",
              description: "This release includes a database migration.",
              action: "Update any automation that relies on this endpoint.",
              confidence: "high",
              evidence: [
                {
                  type: "file",
                  ref: "backend/src/db/migrations/20260429000000_example.ts",
                  path: "backend/src/db/migrations/20260429000000_example.ts"
                }
              ]
            }
          ]
        })
      }
    ],
    expectedErrors: [`${validRelease.version}.yaml uses unclear operator action`]
  }
];

describe("validateUpgradeImpactData", () => {
  it.each(validationCases)("$name", async ({ index, releases, invalidJsonFiles, expectedErrors }) => {
    const dataDir = await writeFixture({ index, releases, invalidJsonFiles });
    const result = await validateUpgradeImpactData({ dataDir, skipGitChecks: true });

    for (const expectedError of expectedErrors) {
      expect(result.errors.some((error) => error.includes(expectedError))).toBe(true);
    }

    if (expectedErrors.length === 0) {
      expect(result.errors).toEqual([]);
    }
  });

  it("warns on stderr when a release file is missing from the index", async () => {
    const dataDir = await writeFixture({
      index: makeIndex([]),
      releases: [{ fileName: `${validRelease.version}.yaml`, release: validRelease }]
    });

    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    try {
      const result = await validateUpgradeImpactData({ dataDir, skipGitChecks: true });

      expect(result.errors).toEqual([]);
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining(`Skipping ${validRelease.version}.yaml; it is not listed in index.yaml.`)
      );
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("validates fragments in the changes directory", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "upgrade-impact-"));
    const dataDir = path.join(dir, "data");
    const changesDir = path.join(dir, "changes");
    await fs.mkdir(path.join(dataDir, "releases"), { recursive: true });
    await fs.mkdir(changesDir);
    await fs.writeFile(path.join(dataDir, "index.yaml"), stringify(makeIndex([])));
    await fs.writeFile(path.join(changesDir, "README.md"), "docs");
    await fs.writeFile(
      path.join(changesDir, "good.yaml"),
      stringify({ category: "config", impactLevel: "low", title: "T", description: "D", action: "A" })
    );
    await fs.writeFile(path.join(changesDir, "bad.yaml"), stringify({ category: "config", title: "T" }));
    await fs.writeFile(
      path.join(changesDir, "vague.yaml"),
      stringify({
        category: "breaking",
        impactLevel: "low",
        title: "Vague",
        description: "D",
        action: "Update any automation that calls the endpoint."
      })
    );
    await fs.writeFile(path.join(changesDir, "Bad_Name.yml"), "");
    await fs.writeFile(
      path.join(changesDir, "migrations.yaml"),
      stringify({
        category: "database",
        impactLevel: "low",
        title: "database migrations run at  startup",
        description: "D",
        action: "A"
      })
    );
    await fs.writeFile(
      path.join(changesDir, "same-title.yaml"),
      stringify({ category: "deployment", impactLevel: "low", title: " t ", description: "D", action: "A" })
    );

    const { errors } = await validateUpgradeImpactData({ dataDir, changesDir, skipGitChecks: true });

    expect(errors).toHaveLength(4);
    expect(errors[0]).toContain("changes/Bad_Name.yml must be named");
    expect(errors[1]).toContain("changes/bad.yaml is not a valid upgrade impact fragment");
    expect(errors[2]).toContain("changes/migrations.yaml uses the title");
    expect(errors[3]).toContain("changes/vague.yaml uses unclear operator action");
  });

  const validateFragment = async (fields: { description: string; action: string }) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "upgrade-impact-"));
    const dataDir = path.join(dir, "data");
    const changesDir = path.join(dir, "changes");
    await fs.mkdir(path.join(dataDir, "releases"), { recursive: true });
    await fs.mkdir(changesDir);
    await fs.writeFile(path.join(dataDir, "index.yaml"), stringify(makeIndex([])));
    await fs.writeFile(
      path.join(changesDir, "note.yaml"),
      stringify({ category: "breaking", impactLevel: "low", title: "T", ...fields })
    );

    return (await validateUpgradeImpactData({ dataDir, changesDir, skipGitChecks: true })).errors;
  };

  it.each([
    "Infisical v0.158.0 changes how backend/src/lib/config/env.ts reads REDIS_URL. Set it before upgrading.",
    "Routes reject values over 10.5 MB, e.g. imported PEMs. See https://infisical.com/docs/self-hosting/overview.html for details.",
    "Set `AUDIT_LOG_RETENTION_DAYS=0` (i.e. keep logs forever) vs. the new default. Requests return 400.",
    "POST /api/v1/pki/ca/:caId/issue-certificate rejects more than 100 SANs (approx. the old cap)."
  ])("counts at most two sentences in %s", async (text) => {
    expect(await validateFragment({ description: text, action: text })).toEqual([]);
  });

  it("rejects a description or action over two sentences", async () => {
    const errors = await validateFragment({
      description:
        "Certificate Manager Product Admins no longer receive implicit Admin or Operator access on Certificate Authorities, Certificate Policies, and Certificate Profiles they do not hold a role on. Existing permanent active Product Admins (users, machine identities, and groups) are backfilled as Admins on existing items during the migration. Temporary Product Admins, legacy custom project roles with CA/policy/profile edit permissions, and newly added Product Admins or Terraform machine identities are skipped by the backfill and start with default Read access. During a rolling deploy, any CA, policy, or profile created by an older pod has no initial Admin.",
      action: "Upgrade to v0.158.0. Then restart. `REDIS_URL` must be set."
    });

    expect(errors).toEqual([
      "changes/note.yaml has 4 sentences in description. Keep it to one or two sentences (move steps into action).",
      "changes/note.yaml has 3 sentences in action. Keep it to one or two sentences (put a longer procedure on a docs page and link to it)."
    ]);
  });
});
