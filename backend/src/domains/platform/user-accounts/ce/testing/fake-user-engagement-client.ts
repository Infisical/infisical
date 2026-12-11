import { TUserEngagementClient } from "../services/dependencies";

export class FakeUserEngagementClient implements TUserEngagementClient {
  configured = true;

  readonly wishes: Parameters<TUserEngagementClient["fileWish"]>[0][] = [];

  isConfigured(): boolean {
    return this.configured;
  }

  async fileWish(wish: Parameters<TUserEngagementClient["fileWish"]>[0]): Promise<void> {
    this.wishes.push(wish);
  }
}
