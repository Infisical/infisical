import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { DataSource, TNewDataSourceInput } from "./data-source";
import { GitLabDataSourceScope } from "./providers/gitlab/gitlab-secret-scanning-enums";
import {
  DataSourceWebhookChange,
  PullRequestDecision,
  PushDecision,
  SecretScanningDataSource
} from "./secret-scanning-enums";

const NOW = new Date("2026-01-01T00:00:00Z");

const gitLabConfigs = {
  [GitLabDataSourceScope.Group]: {
    scope: GitLabDataSourceScope.Group as const,
    groupId: 7,
    isScanMergeCommitsEnabled: true
  },
  [GitLabDataSourceScope.Account]: { scope: GitLabDataSourceScope.Account as const, isScanMergeCommitsEnabled: true },
  [GitLabDataSourceScope.Project]: {
    scope: GitLabDataSourceScope.Project as const,
    projectId: 42,
    isScanMergeCommitsEnabled: true
  }
};

const createDataSource = (input: Partial<TNewDataSourceInput> = {}) =>
  DataSource.create(
    {
      name: "source",
      type: SecretScanningDataSource.GitHub,
      config: { isScanMergeCommitsEnabled: true },
      connectionId: "connection-1",
      projectId: "project-1",
      ...input
    },
    NOW
  );

const createGitLabDataSource = (scope: GitLabDataSourceScope, input: Partial<TNewDataSourceInput> = {}) =>
  createDataSource({ type: SecretScanningDataSource.GitLab, config: gitLabConfigs[scope], ...input });

const DISCOVERY_REFUSAL = new RuleViolationError({
  message: "Discovering new projects requires a GitLab group scope. Select a group or turn off discovery."
});

describe("DataSource.create", () => {
  test("should turn every scan option on when none is given", () => {
    // Action
    const record = createDataSource().toJSON();

    // Assert
    expect(record).toMatchObject({
      isHistoricalScanEnabled: true,
      isScanNewCommitsEnabled: true,
      isDiscoveryEnabled: true,
      isAutoScanEnabled: true,
      isDisconnected: false,
      externalId: null,
      encryptedCredentials: null,
      createdAt: NOW
    });
  });

  test("should apply the deprecated auto scan flag to both scan options when they are left out", () => {
    // Action
    const record = createDataSource({ isAutoScanEnabled: false }).toJSON();

    // Assert
    expect(record).toMatchObject({
      isHistoricalScanEnabled: false,
      isScanNewCommitsEnabled: false,
      isAutoScanEnabled: false
    });
  });

  test("should mirror the new commits option into the deprecated flag when both are given", () => {
    // Action
    const record = createDataSource({ isAutoScanEnabled: true, isScanNewCommitsEnabled: false }).toJSON();

    // Assert
    expect(record).toMatchObject({
      isHistoricalScanEnabled: true,
      isScanNewCommitsEnabled: false,
      isAutoScanEnabled: false
    });
  });

  test("should leave discovery off when a GitLab data source has no group", () => {
    expect(createGitLabDataSource(GitLabDataSourceScope.Group).isDiscoveryEnabled).toBe(true);
    expect(createGitLabDataSource(GitLabDataSourceScope.Account).isDiscoveryEnabled).toBe(false);
    expect(createGitLabDataSource(GitLabDataSourceScope.Project).isDiscoveryEnabled).toBe(false);
  });

  test("should refuse discovery when a GitLab data source has no group", () => {
    expect(() => createGitLabDataSource(GitLabDataSourceScope.Account, { isDiscoveryEnabled: true })).toThrow(
      DISCOVERY_REFUSAL
    );
  });
});

describe("DataSource.assertConnectionIsUnused", () => {
  test("should refuse a connection when another data source uses it", () => {
    expect(() => DataSource.assertConnectionIsUnused(null)).not.toThrow();
    expect(() => DataSource.assertConnectionIsUnused(createDataSource())).toThrow(
      new RuleViolationError({
        message: "This App Connection is already in use by another Secret Scanning Data Source"
      })
    );
  });
});

describe("DataSource.assertInstallationIsUnused", () => {
  test("should name the project when another data source has the installation", () => {
    expect(() => DataSource.assertInstallationIsUnused(null)).not.toThrow();
    expect(() => DataSource.assertInstallationIsUnused(createDataSource())).toThrow(
      new RuleViolationError({
        message: 'A Data Source already exists for this GitHub Radar Connection in the Project with ID "project-1"'
      })
    );
  });
});

describe("DataSource.notFound", () => {
  test("should name the provider and what was looked up when there is no such data source", () => {
    // Action
    const byId = DataSource.notFound({ type: SecretScanningDataSource.GitLab, id: "ds-1" });
    const byName = DataSource.notFound({ type: SecretScanningDataSource.GitHub, name: "source" });

    // Assert
    expect(byId).toBeInstanceOf(EntityNotFoundError);
    expect(byId.message).toBe('Could not find GitLab Data Source with ID "ds-1"');
    expect(byName.message).toBe('Could not find GitHub Data Source with name "source"');
  });
});

describe("DataSource.nameTaken", () => {
  test("should name the data source and project when the name is taken", () => {
    expect(DataSource.nameTaken({ name: "source", projectId: "project-1" }).message).toBe(
      'A Secret Scanning Data Source with the name "source" already exists for the project with ID "project-1"'
    );
  });
});

describe("DataSource.webhookChange", () => {
  test.each([
    { discovers: true, scansNewCommits: false, hasWebhook: false, expected: DataSourceWebhookChange.Create },
    { discovers: false, scansNewCommits: true, hasWebhook: false, expected: DataSourceWebhookChange.Create },
    { discovers: false, scansNewCommits: false, hasWebhook: true, expected: DataSourceWebhookChange.Remove },
    { discovers: true, scansNewCommits: true, hasWebhook: true, expected: DataSourceWebhookChange.None },
    { discovers: false, scansNewCommits: false, hasWebhook: false, expected: DataSourceWebhookChange.None }
  ])(
    "should be $expected when discovery is $discovers, new commits $scansNewCommits and a webhook exists $hasWebhook",
    ({ discovers, scansNewCommits, hasWebhook, expected }) => {
      // Setup
      const dataSource = createDataSource({
        isDiscoveryEnabled: discovers,
        isScanNewCommitsEnabled: scansNewCommits
      }).completeSetup({ encryptedCredentials: hasWebhook ? Buffer.from("credentials") : undefined });

      // Assert
      expect(dataSource.webhookChange).toBe(expected);
    }
  );
});

describe("DataSource.isScanMergeCommitsEnabled", () => {
  test("should be on when the config was saved before the option existed", () => {
    // Setup
    const record = createDataSource().toJSON();

    // Assert
    expect(DataSource.restore({ ...record, config: {} as never }).isScanMergeCommitsEnabled).toBe(true);
    expect(
      DataSource.restore({ ...record, config: { isScanMergeCommitsEnabled: false } }).isScanMergeCommitsEnabled
    ).toBe(false);
  });
});

describe("DataSource.changeSettings", () => {
  test("should change only the given columns when the rest are left out", () => {
    // Setup
    const dataSource = createDataSource();

    // Action
    const { next, changes } = dataSource.changeSettings({ name: "renamed", description: null });

    // Assert
    expect(Object.entries(changes).filter(([, value]) => value !== undefined)).toEqual([
      ["name", "renamed"],
      ["description", null]
    ]);
    expect(next.toJSON()).toEqual({ ...dataSource.toJSON(), name: "renamed", description: null });
  });

  test("should keep the deprecated flag in sync when the new commits option changes", () => {
    // Action
    const { changes } = createDataSource().changeSettings({ isScanNewCommitsEnabled: false });

    // Assert
    expect(changes).toMatchObject({ isScanNewCommitsEnabled: false, isAutoScanEnabled: false });
    expect(changes.isHistoricalScanEnabled).toBeUndefined();
  });

  test("should refuse discovery when the data source has no GitLab group", () => {
    expect(() =>
      createGitLabDataSource(GitLabDataSourceScope.Project).changeSettings({ isDiscoveryEnabled: true })
    ).toThrow(DISCOVERY_REFUSAL);
  });

  test("should refuse a config with another GitLab scope and accept another group", () => {
    // Setup
    const dataSource = createGitLabDataSource(GitLabDataSourceScope.Group);

    // Assert
    expect(() => dataSource.changeSettings({ config: gitLabConfigs[GitLabDataSourceScope.Account] })).toThrow(
      new RuleViolationError({ message: "Cannot change Data Source scope after creation." })
    );
    expect(() =>
      dataSource.changeSettings({ config: { ...gitLabConfigs[GitLabDataSourceScope.Group], groupId: 8 } })
    ).not.toThrow();
  });
});

describe("DataSource.gainedDiscoveryIn", () => {
  test("should be true only when discovery goes from off to on", () => {
    // Setup
    const on = createDataSource({ isDiscoveryEnabled: true });
    const off = createDataSource({ isDiscoveryEnabled: false });

    // Assert
    expect(off.gainedDiscoveryIn(on)).toBe(true);
    expect(on.gainedDiscoveryIn(on)).toBe(false);
    expect(on.gainedDiscoveryIn(off)).toBe(false);
  });
});

describe("DataSource.assertType", () => {
  test("should refuse another provider's route", () => {
    // Setup
    const dataSource = createDataSource();

    // Assert
    expect(() => dataSource.assertType(SecretScanningDataSource.GitHub)).not.toThrow();
    expect(() => dataSource.assertType(SecretScanningDataSource.GitLab)).toThrow(
      new RuleViolationError({
        message: `Secret Scanning Data Source with ID "${dataSource.id}" is not configured for GitLab`
      })
    );
  });
});

describe("DataSource when disconnected", () => {
  test("should refuse scans, listing and additions, each saying why", () => {
    // Setup
    const dataSource = DataSource.restore({ ...createDataSource().toJSON(), isDisconnected: true });

    // Assert
    expect(() => dataSource.assertCanBeScanned()).toThrow(
      new RuleViolationError({
        message:
          'Data Source "source" is disconnected from GitHub, so it can\'t be scanned. Delete it and connect GitHub again.'
      })
    );
    expect(() => dataSource.assertResourcesCanBeListed()).toThrow(
      "is disconnected from GitHub, so its resources can't be listed. Delete it and connect GitHub again."
    );
    expect(() => dataSource.assertAcceptsResources()).toThrow(
      "is disconnected from GitHub, so resources can't be added to it. Delete it and connect GitHub again."
    );
  });
});

describe("DataSource.assertAcceptsResources", () => {
  test("should refuse a data source of a single GitLab project", () => {
    expect(() => createDataSource().assertAcceptsResources()).not.toThrow();
    expect(() => createGitLabDataSource(GitLabDataSourceScope.Account).assertAcceptsResources()).not.toThrow();
    expect(() => createGitLabDataSource(GitLabDataSourceScope.Project).assertAcceptsResources()).toThrow(
      new RuleViolationError({
        message: 'Data Source "source" scans a single GitLab project, so projects can\'t be added to it.'
      })
    );
  });
});

describe("DataSource.assertAcceptsAllResources", () => {
  test("should refuse a GitLab data source with no group", () => {
    expect(() => createGitLabDataSource(GitLabDataSourceScope.Group).assertAcceptsAllResources()).not.toThrow();
    expect(() => createGitLabDataSource(GitLabDataSourceScope.Account).assertAcceptsAllResources()).toThrow(
      new RuleViolationError({
        message: 'Data Source "source" isn\'t scoped to a GitLab group, so projects have to be added one at a time.'
      })
    );
  });
});

describe("DataSource.decidePush", () => {
  test.each([
    { known: true, commits: true, discovers: false, history: true, expected: PushDecision.ScanDiff },
    { known: true, commits: false, discovers: true, history: true, expected: PushDecision.IgnoreNewCommitsDisabled },
    { known: false, commits: true, discovers: false, history: true, expected: PushDecision.IgnoreDiscoveryDisabled },
    { known: false, commits: true, discovers: true, history: true, expected: PushDecision.AddAndScanHistory },
    { known: false, commits: false, discovers: true, history: true, expected: PushDecision.AddAndScanHistory },
    { known: false, commits: true, discovers: true, history: false, expected: PushDecision.AddAndScanDiff },
    { known: false, commits: false, discovers: true, history: false, expected: PushDecision.Add }
  ])(
    "should $expected when known is $known, new commits $commits, discovery $discovers and history $history",
    ({ known, commits, discovers, history, expected }) => {
      // Setup
      const dataSource = createDataSource({
        isScanNewCommitsEnabled: commits,
        isDiscoveryEnabled: discovers,
        isHistoricalScanEnabled: history
      });

      // Assert
      expect(dataSource.decidePush({ isKnownResource: known })).toBe(expected);
    }
  );
});

describe("DataSource.decidePullRequest", () => {
  test.each([
    { known: true, commits: true, discovers: false, expected: PullRequestDecision.Check },
    { known: false, commits: true, discovers: true, expected: PullRequestDecision.AddAndCheck },
    { known: false, commits: true, discovers: false, expected: PullRequestDecision.IgnoreDiscoveryDisabled },
    { known: true, commits: false, discovers: true, expected: PullRequestDecision.IgnoreNewCommitsDisabled },
    { known: false, commits: false, discovers: true, expected: PullRequestDecision.IgnoreNewCommitsDisabled }
  ])(
    "should $expected when known is $known, new commits $commits and discovery $discovers",
    ({ known, commits, discovers, expected }) => {
      // Setup
      const dataSource = createDataSource({ isScanNewCommitsEnabled: commits, isDiscoveryEnabled: discovers });

      // Assert
      expect(dataSource.decidePullRequest({ isKnownResource: known })).toBe(expected);
    }
  );
});

describe("DataSource.isGitHubInstallation", () => {
  test("should match only a GitHub data source of that installation", () => {
    // Setup
    const gitHub = createDataSource().completeSetup({ externalId: "12" });
    const gitLab = createGitLabDataSource(GitLabDataSourceScope.Group).completeSetup({ externalId: "12" });

    // Assert
    expect(gitHub.isGitHubInstallation(12)).toBe(true);
    expect(gitHub.isGitHubInstallation(13)).toBe(false);
    expect(gitLab.isGitHubInstallation(12)).toBe(false);
  });
});

describe("DataSource provider failures", () => {
  test("should name the connection's provider and what couldn't be read", () => {
    // Setup
    const dataSource = createGitLabDataSource(GitLabDataSourceScope.Group);

    // Assert
    expect(dataSource.resourceListingFailed().message).toBe(
      'Could not list resources from GitLab for Data Source "source". Check that its App Connection still has access, then try again.'
    );
    expect(dataSource.addableResourceListingFailed().message).toBe(
      'Could not list projects from GitLab for Data Source "source". Check that its App Connection still has access, then try again.'
    );
    expect(dataSource.resourceInaccessible("group/one").message).toBe(
      'The App Connection for Data Source "source" can\'t access "group/one". Check the name, or give the connection access in GitLab.'
    );
  });
});

describe("DataSource.toJSON", () => {
  test("should return the record it was restored from", () => {
    // Setup
    const record = {
      ...createDataSource().toJSON(),
      externalId: "12",
      description: "a source",
      encryptedCredentials: Buffer.from("credentials"),
      isAutoScanEnabled: null,
      isScanNewCommitsEnabled: false
    };

    // Assert
    expect(DataSource.restore(record).toJSON()).toEqual(record);
  });
});
