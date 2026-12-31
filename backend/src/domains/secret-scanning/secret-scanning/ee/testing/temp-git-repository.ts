import { execFile } from "child_process";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { pathToFileURL } from "url";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

// A repository in a temporary folder with `main` as its default branch. The machine's own git config is left out, so
// commit signing or hooks set there don't apply.
export class TempGitRepository {
  private constructor(readonly path: string) {}

  static async create(): Promise<TempGitRepository> {
    const repository = new TempGitRepository(await mkdtemp(join(tmpdir(), "temp-git-repository-")));
    await repository.git(["init", "--initial-branch=main"]);
    return repository;
  }

  get url(): string {
    return pathToFileURL(this.path).href;
  }

  // Returns the trimmed output.
  async git(args: string[], { date }: { date?: string } = {}): Promise<string> {
    const { stdout } = await execFileAsync("git", args, {
      cwd: this.path,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {})
      }
    });
    return stdout.trim();
  }

  // Writes `<name>.txt` and commits it. Returns the commit's SHA.
  async commit(name: string, { date, content = name }: { date?: string; content?: string | Buffer } = {}) {
    await writeFile(join(this.path, `${name}.txt`), content);
    await this.git(["add", "."], { date });
    await this.git(["commit", "-m", name], { date });
    return this.git(["rev-parse", "HEAD"]);
  }

  async remove(): Promise<void> {
    await rm(this.path, { recursive: true, force: true });
  }
}
