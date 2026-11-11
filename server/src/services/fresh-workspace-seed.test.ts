import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { materializeFreshWorkspaceSeed } from "./fresh-workspace-seed.js";

const execFile = promisify(execFileCallback);
const git = async (cwd: string, ...args: string[]) =>
  (await execFile("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args])).stdout.trim();

describe("materializeFreshWorkspaceSeed", () => {
  let scratch: string | null = null;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (scratch) await rm(scratch, { recursive: true, force: true });
    scratch = null;
  });

  it("seeds from a base ref commit that only a remote-tracking branch contains", async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), "fresh-seed-"));
    vi.stubEnv("PAPERCLIP_HOME", path.join(scratch, "home"));
    const remote = path.join(scratch, "remote.git");
    const upstream = path.join(scratch, "upstream");
    const project = path.join(scratch, "project");
    await execFile("git", ["init", "--bare", "--initial-branch=main", remote]);
    await execFile("git", ["clone", remote, upstream]);
    await writeFile(path.join(upstream, "file.txt"), "one\n");
    await git(upstream, "add", "file.txt");
    await git(upstream, "commit", "-m", "one");
    await git(upstream, "push", "origin", "HEAD:main");
    await execFile("git", ["clone", remote, project]);
    await writeFile(path.join(upstream, "file.txt"), "two\n");
    await git(upstream, "commit", "-am", "two");
    await git(upstream, "push", "origin", "HEAD:main");
    await git(project, "fetch", "origin");
    const remoteCommit = await git(project, "rev-parse", "origin/main");
    expect(await git(project, "rev-parse", "main")).not.toBe(remoteCommit);

    const destination = await materializeFreshWorkspaceSeed({
      companyId: "company-1", issueId: "issue-1", runId: "run-1", sourceCwd: project, baseRef: "origin/main",
    });

    expect(await git(destination, "rev-parse", "HEAD")).toBe(remoteCommit);
    expect(await readFile(path.join(destination, "file.txt"), "utf8")).toBe("two\n");
  });
});

const identity = { companyId: "company-1", issueId: "issue-1" };

function gitSync(cwd: string, ...args: string[]) {
  execFileSync("git", ["-C", cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { stdio: "pipe" });
}

describe("materializeFreshWorkspaceSeed within a larger repository", () => {
  let sandbox: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    sandbox = realpathSync(mkdtempSync(path.join(os.tmpdir(), "fresh-seed-")));
    previousHome = process.env.PAPERCLIP_HOME;
    process.env.PAPERCLIP_HOME = path.join(sandbox, "home");
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    rmSync(sandbox, { recursive: true, force: true });
  });

  function repositoryWithProjectFolder() {
    const repository = path.join(sandbox, "repository");
    const projectFolder = path.join(repository, "context", "epics", "tactics");
    mkdirSync(projectFolder, { recursive: true });
    writeFileSync(path.join(projectFolder, "BRIEF.md"), "brief");
    writeFileSync(path.join(repository, "README.md"), "root");
    gitSync(repository, "init", "--quiet");
    gitSync(repository, "add", ".");
    gitSync(repository, "commit", "--quiet", "-m", "seed");
    return { repository, projectFolder };
  }

  it("seeds a project folder that lives inside a larger repository", async () => {
    const { projectFolder } = repositoryWithProjectFolder();

    const cwd = await materializeFreshWorkspaceSeed({ ...identity, runId: "run-1", sourceCwd: projectFolder });

    expect(path.relative(path.join(process.env.PAPERCLIP_HOME!), cwd).endsWith(path.join("workspace", "context", "epics", "tactics"))).toBe(true);
    expect(readFileSync(path.join(cwd, "BRIEF.md"), "utf8")).toBe("brief");
  });

  it("returns the same folder when the seed is requested again for the same run", async () => {
    const { projectFolder } = repositoryWithProjectFolder();

    const first = await materializeFreshWorkspaceSeed({ ...identity, runId: "run-1", sourceCwd: projectFolder });
    const second = await materializeFreshWorkspaceSeed({ ...identity, runId: "run-1", sourceCwd: projectFolder });

    expect(second).toBe(first);
  });

  it("still seeds a project whose folder is the repository root", async () => {
    const { repository } = repositoryWithProjectFolder();

    const cwd = await materializeFreshWorkspaceSeed({ ...identity, runId: "run-1", sourceCwd: repository });

    expect(path.basename(cwd)).toBe("workspace");
    expect(readFileSync(path.join(cwd, "README.md"), "utf8")).toBe("root");
  });
});
