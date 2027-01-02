export enum DeploymentTypeName {
  USCloud = "us-cloud",
  EUCloud = "eu-cloud",
  Dedicated = "dedicated",
  SelfHosted = "self-hosted"
}

export class DeploymentType {
  private constructor(readonly name: DeploymentTypeName) {}

  static resolve({
    isCloudInstance,
    isDedicated,
    region
  }: {
    isCloudInstance: boolean;
    isDedicated: boolean;
    region?: string;
  }): DeploymentType {
    if (isCloudInstance) {
      return new DeploymentType(region === "eu" ? DeploymentTypeName.EUCloud : DeploymentTypeName.USCloud);
    }
    return new DeploymentType(isDedicated ? DeploymentTypeName.Dedicated : DeploymentTypeName.SelfHosted);
  }
}
