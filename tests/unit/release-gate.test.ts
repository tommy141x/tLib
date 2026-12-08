import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  assertReleasable,
  assertVersionShape,
  bunGit,
  type Git,
  tagRelease,
} from "../../shared/ts/build/release-gate";
import { toSemver } from "../../shared/ts/build/version";

// Real git, not a fake: the gate is a statement about what `git` says, and a stub that
// answers what the gate hopes to hear would prove the gate agrees with itself.
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repo(version = "1.1") {
  const root = mkdtempSync(join(tmpdir(), "tlib-gate-"));
  roots.push(root);
  const git = bunGit(root);
  const run = (...args: string[]) => {
    const r = git(args);
    if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.out}`);
    return r.out;
  };
  run("init", "-q");
  // Repo-local, so nothing depends on the machine's global git config: `tagRelease` runs
  // through `git` without these and failed on a runner with no identity set, and a global
  // signing or hooks setting would have broken the commit below the same way.
  run("config", "user.name", "t");
  run("config", "user.email", "t@example.com");
  run("config", "commit.gpgsign", "false");
  run("config", "tag.gpgsign", "false");
  run("config", "core.hooksPath", join(root, ".git", "no-hooks"));
  writeFileSync(join(root, "fxmanifest.lua"), `version '${version}'\n`);
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: toSemver(version) }));
  writeFileSync(join(root, "a.lua"), "one\n");
  run("add", "-A");
  run("commit", "-q", "-m", "first");
  return { root, git, run };
}

const gate = (r: ReturnType<typeof repo>, version: string, dev = false, inPlace = false) =>
  assertReleasable({
    root: r.root,
    version,
    dev,
    inPlace,
    versionTargets: [{ kind: "json", file: "package.json" }],
    git: r.git,
  });

describe("version shape", () => {
  test("X.Y and X.Y.Z with Z above zero are the only spellings", () => {
    for (const ok of ["1.1", "0.17", "1.1.1", "1.1.12", "10.0"]) {
      expect(() => assertVersionShape(ok)).not.toThrow();
    }
    // `1.1.0` is `1.1` written twice: a second spelling that would dodge the tag lookup.
    for (const bad of ["1.1.0", "1", "v1.1", "1.1.1.1", "1.1-rc1", "1.1+deadbeef", ""]) {
      expect(() => assertVersionShape(bad)).toThrow("is not X.Y or X.Y.Z");
    }
  });
});

describe("release gate", () => {
  test("a clean tree with no tag passes, names the commit and asks for the tag", async () => {
    const r = repo();
    const state = await gate(r, "1.1");
    expect(state).toMatchObject({ version: "1.1", dev: false, needsTag: true });
    expect(state.commit).toMatch(/^[0-9a-f]{7}$/);
  });

  test("an uncommitted change is refused and named", async () => {
    const r = repo();
    writeFileSync(join(r.root, "a.lua"), "two\n");
    await expect(gate(r, "1.1")).rejects.toThrow(/uncommitted changes[\s\S]*a\.lua/);
  });

  test("an untracked file counts: it would ship in the zip", async () => {
    const r = repo();
    writeFileSync(join(r.root, "new.lua"), "x\n");
    await expect(gate(r, "1.1")).rejects.toThrow("uncommitted changes");
  });

  test("a tag on different files refuses the version, whichever way the tag is spelled", async () => {
    for (const tag of ["v1.1", "v1.1.0"]) {
      const r = repo();
      r.run("tag", tag);
      writeFileSync(join(r.root, "a.lua"), "two\n");
      r.run("add", "-A");
      r.run("commit", "-q", "-m", "fix");
      await expect(gate(r, "1.1")).rejects.toThrow(`already released as tag ${tag}`);
    }
  });

  const fixAfterTag = (tag: string) => {
    const r = repo();
    r.run("tag", "-a", tag, "-m", "tLib 1.1 build old");
    writeFileSync(join(r.root, "a.lua"), "two\n");
    r.run("add", "-A");
    r.run("commit", "-q", "-m", "fix");
    return r;
  };

  test("without the flag the refusal says how to ship in place", async () => {
    await expect(gate(fixAfterTag("v1.1"), "1.1")).rejects.toThrow("ship in place with --in-place");
  });

  test("in place moves the tag that holds the version, with the new build id", async () => {
    for (const tag of ["v1.1", "v1.1.0"]) {
      const r = fixAfterTag(tag);
      expect(await gate(r, "1.1", false, true)).toMatchObject({ needsTag: true });
      expect(tagRelease(r.git, "tLib", "1.1", "newbuild", true)).toBe(tag);
      expect(r.run("rev-parse", `${tag}^{commit}`)).toBe(r.run("rev-parse", "HEAD"));
      expect(r.run("cat-file", "-t", `refs/tags/${tag}`)).toBe("tag");
      expect(r.run("tag", "-n1", "-l", tag)).toContain("build newbuild");
      expect(r.run("tag", "-l").split("\n")).toEqual([tag]);
      expect((await gate(r, "1.1")).needsTag).toBe(false);
    }
  });

  test("in place leaves an upload-owed marker that does not dirty the tree; a new tag leaves none", async () => {
    const r = fixAfterTag("v1.1");
    tagRelease(r.git, "tLib", "1.1", "newbuild", true);
    const marker = join(r.root, ".scratch", "portal-pending.json");
    expect(JSON.parse(readFileSync(marker, "utf8"))).toMatchObject({ script: "tLib", version: "1.1", build: "newbuild" });
    expect((await gate(r, "1.1")).needsTag).toBe(false);
    const fresh = repo("1.2");
    tagRelease(fresh.git, "tLib", "1.2", "x", false);
    expect(existsSync(join(fresh.root, ".scratch", "portal-pending.json"))).toBe(false);
  });

  test("in place still refuses a dirty tree and a bad version", async () => {
    const r = fixAfterTag("v1.1");
    await expect(gate(r, "1.1.0", false, true)).rejects.toThrow("is not X.Y or X.Y.Z");
    writeFileSync(join(r.root, "a.lua"), "three\n");
    await expect(gate(r, "1.1", false, true)).rejects.toThrow("uncommitted changes");
  });

  test("the command line flag reaches both calls without a caller passing it", async () => {
    const r = fixAfterTag("v1.1");
    process.argv.push("--in-place");
    try {
      const input = { root: r.root, version: "1.1", dev: false, git: r.git };
      expect(await assertReleasable(input)).toMatchObject({ needsTag: true });
      expect(tagRelease(r.git, "tLib", "1.1", "x")).toBe("v1.1");
    } finally {
      process.argv.splice(process.argv.indexOf("--in-place"), 1);
    }
  });

  test("raising the version after the fix passes", async () => {
    const r = repo();
    r.run("tag", "v1.1");
    writeFileSync(join(r.root, "a.lua"), "two\n");
    writeFileSync(join(r.root, "fxmanifest.lua"), "version '1.1.1'\n");
    writeFileSync(join(r.root, "package.json"), JSON.stringify({ version: "1.1.1" }));
    r.run("add", "-A");
    r.run("commit", "-q", "-m", "fix");
    expect(await gate(r, "1.1.1")).toMatchObject({ needsTag: true });
  });

  test("rebuilding the exact tagged tree is allowed and needs no second tag", async () => {
    const r = repo();
    r.run("tag", "v1.1");
    expect(await gate(r, "1.1")).toMatchObject({ needsTag: false });
  });

  test("package.json disagreeing with the manifest is refused", async () => {
    const r = repo();
    writeFileSync(join(r.root, "package.json"), JSON.stringify({ version: "1.0.0" }));
    r.run("add", "-A");
    r.run("commit", "-q", "-m", "stale");
    await expect(gate(r, "1.1")).rejects.toThrow("Version sync missed package.json");
  });

  test("tagRelease records the version, so the NEXT build is refused", async () => {
    const r = repo();
    const state = await gate(r, "1.1");
    expect(tagRelease(r.git, "tLib", state.version, "20261113-deadbeef")).toBe("v1.1");
    expect(r.run("tag", "-n1", "-l", "v1.1")).toContain("tLib 1.1 build 20261113-deadbeef");
    expect((await gate(r, "1.1")).needsTag).toBe(false);
    writeFileSync(join(r.root, "a.lua"), "two\n");
    r.run("add", "-A");
    r.run("commit", "-q", "-m", "fix");
    await expect(gate(r, "1.1")).rejects.toThrow("already released as tag v1.1");
  });

  test("a tag that cannot be made says the zip exists without one", () => {
    const r = repo();
    r.run("tag", "v1.1");
    expect(() => tagRelease(r.git, "tLib", "1.1", "x")).toThrow("could not be created");
  });

  test("--dev skips every refusal and marks a modified tree in the commit", async () => {
    const r = repo();
    r.run("tag", "v1.1");
    writeFileSync(join(r.root, "a.lua"), "two\n");
    const state = await gate(r, "1.1", true);
    expect(state).toMatchObject({ dev: true, needsTag: false });
    expect(state.commit).toMatch(/^[0-9a-f]{7}\+dirty$/);
  });

  test("outside a git checkout a release is refused and a dev build says unknown", async () => {
    const root = mkdtempSync(join(tmpdir(), "tlib-nogit-"));
    roots.push(root);
    // Git is told not to look above `root`: a TEMP that sits inside some checkout (a CI
    // workspace, a redirected TEMP) would otherwise make this "a git checkout" after all.
    const git: Git = (args) => {
      const proc = Bun.spawnSync(["git", ...args], {
        cwd: root,
        env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(root) },
        stdout: "pipe",
        stderr: "pipe",
      });
      return { ok: proc.exitCode === 0, out: proc.stdout.toString().trim() };
    };
    const input = { root, version: "1.1", git };
    await expect(assertReleasable({ ...input, dev: false })).rejects.toThrow("not a git checkout");
    expect((await assertReleasable({ ...input, dev: true })).commit).toBe("unknown");
  });
});
