import { APP_CONNECTION_NAME_MAP } from "@app/domains/platform/app-connections/ce/module";

import { SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP } from "./secret-scanning-connection-map";
import { SecretScanningDataSource } from "./secret-scanning-enums";
import { AUTO_SYNC_DESCRIPTION_HELPER, SECRET_SCANNING_DATA_SOURCE_NAME_MAP } from "./secret-scanning-maps";

export const SecretScanningDataSources = {
  LIST: (type?: SecretScanningDataSource) => ({
    projectId: `The ID of the project to list ${
      type ? SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type] : "Scanning"
    } Data Sources from. Defaults to the organization's active Secret Scanning project.`
  }),
  GET_BY_ID: (type: SecretScanningDataSource) => ({
    dataSourceId: `The ID of the ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]} Data Source to retrieve.`
  }),
  GET_BY_NAME: (type: SecretScanningDataSource) => ({
    sourceName: `The name of the ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]} Data Source to retrieve.`,
    projectId: `The ID of the project the ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]} Data Source is located in. Defaults to the organization's active Secret Scanning project.`
  }),
  CREATE: (type: SecretScanningDataSource) => {
    const sourceType = SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type];
    const autoScanDescription = AUTO_SYNC_DESCRIPTION_HELPER[type];
    return {
      name: `The name of the ${sourceType} Data Source to create. Must be slug-friendly.`,
      description: `An optional description for the ${sourceType} Data Source.`,
      projectId: `The ID of the project to create the ${sourceType} Data Source in. Defaults to the organization's active Secret Scanning project.`,
      connectionId: `The ID of the ${
        APP_CONNECTION_NAME_MAP[SECRET_SCANNING_DATA_SOURCE_CONNECTION_MAP[type]]
      } Connection to use for this Data Source.`,
      isAutoScanEnabled: `Deprecated: use isHistoricalScanEnabled and isScanNewCommitsEnabled. Sets both when they are not provided.`,
      isHistoricalScanEnabled: `Whether a full scan of existing history runs for ${autoScanDescription.noun} when this Data Source is created, and for ${autoScanDescription.noun} added to its configuration later. Defaults to true.`,
      isScanNewCommitsEnabled: `Whether a scan runs when a ${autoScanDescription.verb} occurs to ${autoScanDescription.noun} associated with this Data Source. Defaults to true.`,
      isDiscoveryEnabled: `Whether ${autoScanDescription.noun} added to the provider after setup are scanned automatically. Defaults to true, except for GitLab project scope, which does not support it.`,
      config: `The configuration parameters to use for this Data Source.`,
      alerts: `The alerts to create with this Data Source, at most one per event. Leave it out to get the default alerts, which email project admins when secrets are detected and when a scan fails. Pass an empty list to create none.`,
      alertEventType: `The event the alert fires on.`,
      alertChannels: `Where the alert is sent. Takes the same channels as the alert API.`
    };
  },
  UPDATE: (type: SecretScanningDataSource) => {
    const typeName = SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type];
    const autoScanDescription = AUTO_SYNC_DESCRIPTION_HELPER[type];

    return {
      dataSourceId: `The ID of the ${typeName} Data Source to be updated.`,
      name: `The updated name of the ${typeName} Data Source. Must be slug-friendly.`,
      description: `The updated description of the ${typeName} Data Source.`,
      isAutoScanEnabled: `Deprecated: use isHistoricalScanEnabled and isScanNewCommitsEnabled. Sets both when they are not provided.`,
      isHistoricalScanEnabled: `Whether a full scan of existing history runs for ${autoScanDescription.noun} added to this Data Source's configuration.`,
      isScanNewCommitsEnabled: `Whether a scan runs when a ${autoScanDescription.verb} occurs to ${autoScanDescription.noun} associated with this Data Source.`,
      isDiscoveryEnabled: `Whether ${autoScanDescription.noun} added to the provider after setup are scanned automatically. Not supported for GitLab project scope.`,
      config: `The updated configuration parameters to use for this Data Source.`
    };
  },
  DELETE: (type: SecretScanningDataSource) => ({
    dataSourceId: `The ID of the ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]} Data Source to be deleted.`
  }),
  SCAN: (type: SecretScanningDataSource) => ({
    dataSourceId: `The ID of the ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]} Data Source to trigger a scan for.`,
    resourceId: `The ID of the individual Data Source resource to trigger a scan for.`
  }),
  LIST_RESOURCES: (type: SecretScanningDataSource) => ({
    dataSourceId: `The ID of the ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]} Data Source to list resources from.`,
    search: "Only return resources whose name contains this text, ignoring case.",
    orderBy:
      "The field to order resources by: name, status, or lastScanned. Status orders by what needs attention first in ascending order: failed scans, unresolved findings (most first), running scans, queued scans, never scanned, then clean.",
    orderDirection: "The direction to order resources in. Either 'asc' or 'desc'.",
    offset: "The number of resources to skip.",
    limit: "The number of resources to return."
  }),
  LIST_SCANS: (type: SecretScanningDataSource) => ({
    dataSourceId: `The ID of the ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]} Data Source to list scans for.`
  }),
  ADD_RESOURCE: (type: SecretScanningDataSource) => ({
    dataSourceId: `The ID of the ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]} Data Source to add resources to.`,
    resourceName: `The full name of the ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]} resource to scan, as the App Connection lists it. A resource already added is ignored.`
  }),
  REMOVE_RESOURCE: (type: SecretScanningDataSource) => ({
    dataSourceId: `The ID of the ${SECRET_SCANNING_DATA_SOURCE_NAME_MAP[type]} Data Source to remove the resource from.`,
    resourceId:
      "The ID of the resource to remove. Its scans, and the places its findings were found, are deleted with it. A finding found only there is deleted too."
  }),
  CONFIG: {
    SHARED: {
      isScanMergeCommitsEnabled:
        "Whether realtime scans include merge commits. Turning it off leaves out changes made while resolving a merge conflict. An update replaces the whole configuration, so leaving this out of one turns it back on. Defaults to true."
    },
    GITLAB: {
      scope:
        "Where projects are added from: account (projects the connection can read, added one at a time), group, or project (deprecated, kept for existing Data Sources).",
      projectId: "The ID of the project to scan.",
      projectName: "The name of the project to scan.",
      groupId: "The ID of the group to scan projects from.",
      groupName: "The name of the group to scan projects from."
    },
    BITBUCKET: {
      workspaceSlug: "The workspace to scan."
    }
  }
};

export const SecretScanningFindings = {
  LIST: {
    projectId: `The ID of the project to list Secret Scanning Findings from. Defaults to the organization's active Secret Scanning project.`,
    status: "Only return findings with this status.",
    dataSourceId: "Only return findings found in this Data Source, in any of its resources.",
    resourceId:
      "Only return findings found in this resource, such as a repository or project. A finding is also found in any other resource with the same secret.",
    scanId: "Only return findings this scan found in a new location.",
    orderBy:
      "The field to sort findings by. Sorting by `author` and by `resourceName` is deprecated: a finding can span several resources, so they sort by one of its locations.",
    orderDirection: "The direction to sort findings in.",
    offset: "The number of findings to skip, for pagination.",
    limit: "The maximum number of findings to return, from 1 to 100."
  },
  DEPRECATED_FIRST_LOCATION:
    "Deprecated: describes only the first place the secret was found. Use the finding's locations instead.",
  DEPRECATED_NAMED_RESOURCE:
    "Deprecated: describes only one of the resources the secret was found in. Use `resources` instead.",
  RESOURCES:
    "Every resource the secret was found in, with how many places in each. The resource a list was filtered by comes first.",
  LIST_LOCATIONS: {
    findingId: "The ID of the Secret Scanning Finding to list the locations of.",
    resourceId: "Only return the places the secret was found in this resource.",
    offset: "The number of locations to skip, for pagination.",
    limit: "The maximum number of locations to return, from 1 to 100."
  },
  UPDATE: {
    findingId: "The ID of the Secret Scanning Finding to update.",
    status: "The updated status of the specified Secret Scanning Finding.",
    triageComment: "A comment explaining the status given to this finding."
  }
};

export const SecretScanningConfigs = {
  GET_BY_PROJECT_ID: {
    projectId: `The ID of the project to retrieve the Secret Scanning Configuration for. Defaults to the organization's active Secret Scanning project.`
  },
  UPDATE: {
    projectId:
      "The ID of the project to update the Secret Scanning Configuration for. Defaults to the organization's active Secret Scanning project.",
    content: "The contents of the Secret Scanning Configuration file."
  }
};
