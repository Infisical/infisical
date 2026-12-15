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
});
