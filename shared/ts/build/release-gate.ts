/**
 * Refuses a release that cannot be told apart from the one before it.
 *
 * tLib 1.1 was republished four times under one number while the `v1.1` tag stayed on
 * the first commit, and `prod` zips the WORKING TREE, so what customers held matched no
 * commit. Every one of those builds printed `v1.1 -- up to date`. `version` is the
 * compatibility contract (`tlib_min_version` compares it), so a build someone could be
 * running needs a version of its own; the tag is the record that the version is taken.
 *
 *   dirty tree        refused: the zip would hold bytes no commit holds
 *   tag, other tree   refused: that version already names different bytes
 *   odd version shape refused: see `assertVersionShape`
 *
 * `dev` skips all three, for building to look at rather than to ship.
 *
 * `--in-place` is how a fix ships under the version customers already have (Tommy's default):
 * the tag rule is the one it lifts, and the tag moves to this commit once the zip exists.
 * The `tlib_build` and `tlib_commit` stamps are then what tells the builds apart. A moved tag
 * is pushed with `git push --force <remote> refs/tags/vX.Y`, that tag only, to our Gitea.
 *
 * Both functions read the flag from the command line themselves, so every product's
 * `bun run prod --in-place` works without its prod.ts handling it.
 *
 * A moved tag names bytes no customer has until the portal/GitHub file is swapped, and that
 * swap deletes the live download before the upload. tDetector 2.1 once had no download for
 * about a day because a swap stopped half way. So an in-place tag also writes
 * `.scratch/portal-pending.json`, which stays until the swapped download has been checked.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBackVersions, throwIfMissed, toSemver, type VersionTarget } from "./version.ts";

export type Git = (args: string[]) => { ok: boolean; out: string };

export const bunGit =
  (cwd: string): Git =>
  (args) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    const ok = proc.exitCode === 0;
    // On failure the reason is on stderr ("Please tell me who you are"); without it the
    // refusal built from `out` says only "git failed".
    const out = (
      ok ? proc.stdout.toString() : proc.stdout.toString() + proc.stderr.toString()
    ).trim();
    return { ok, out };
  };

export interface ReleaseState {
  version: string;
  /** `abc1234`, or `abc1234+dirty` for a dev build off a modified tree. */
  commit: string;
  /** A dev build: no gate ran and nothing is tagged. */
  dev: boolean;
  /** The gate passed and no tag names this version yet. */
  needsTag: boolean;
}

/**
 * `X.Y`, or `X.Y.Z` with Z above zero. The manifest drops a trailing `.0`
 * (250cec3, tDetector), so `1.1` and `1.1.0` are the same version spelled two ways;
 * allowing both would let a second spelling dodge the tag lookup. A patch exists only
 * to say "same X.Y, different bytes", which is why it is the one thing that may appear.
 */
export function assertVersionShape(version: string): void {
  if (!/^\d+\.\d+(\.[1-9]\d*)?$/.test(version)) {
    throw new Error(
      `fxmanifest.lua version '${version}' is not X.Y or X.Y.Z (Z above zero). A trailing .0 is ` +
        `dropped, not written: '1.1', then '1.1.1'.`
    );
  }
}

const askedInPlace = () => process.argv.includes("--in-place");

/** Tags that could name `version`: the manifest spelling and its padded semver. */
function tagNames(version: string): string[] {
  return [...new Set([`v${version}`, `v${toSemver(version)}`])];
}

export async function assertReleasable(opts: {
  root: string;
  version: string;
  dev: boolean;
  versionTargets?: VersionTarget[];
  git: Git;
  inPlace?: boolean;
}): Promise<ReleaseState> {
  const { root, version, dev, git, inPlace = askedInPlace() } = opts;

  const head = git(["rev-parse", "--short=7", "HEAD"]);
  // .scratch never ships, and the pending marker below lives there until the upload is checked.
  const dirty = git(["status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude).scratch"]);
  if (!head.ok || !dirty.ok) {
    if (dev) return { version, commit: "unknown", dev, needsTag: false };
    throw new Error(
      `${root} is not a git checkout, so this build cannot be tied to a commit. Release from a ` +
        `clone, or pass --dev for a build that will not be shipped.`
    );
  }
  const isDirty = dirty.out !== "";
  const commit = isDirty ? `${head.out}+dirty` : head.out;
  if (dev) return { version, commit, dev, needsTag: false };

  assertVersionShape(version);

  for (const { file, expected, actual } of await readBackVersions(
    opts.versionTargets ?? [],
    root
  )) {
    throwIfMissed(file, expected, actual, version);
  }

  if (isDirty) {
    const files = dirty.out.split("\n").slice(0, 8).join("\n  ");
    throw new Error(
      `The working tree has uncommitted changes, and the zip is built from the working tree, ` +
        `so it would match no commit:\n  ${files}\nCommit them, or pass --dev for a build that ` +
        `will not be shipped.`
    );
  }

  const tree = git(["rev-parse", "HEAD^{tree}"]).out;
  for (const tag of tagNames(version)) {
    const tagged = git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{tree}`]);
    if (!tagged.ok) continue;
    if (tagged.out === tree) return { version, commit, dev, needsTag: false };
    if (!inPlace) {
      throw new Error(
        `Version ${version} is already released as tag ${tag}, on different files than this ` +
          `tree holds: ship in place with --in-place (Tommy's default), or bump only if Tommy ` +
          `asked for a release.`
      );
    }
    return { version, commit, dev, needsTag: true };
  }
  return { version, commit, dev, needsTag: true };
}

/** Records the version as taken. Annotated so the build id travels with the tag. */
export function tagRelease(
  git: Git,
  name: string,
  version: string,
  buildId: string,
  inPlace = askedInPlace()
): string {
  // In place, move the tag that already names this version, however it is spelled: leaving
  // `v1.1.0` behind while creating `v1.1` would refuse the next build.
  const held = inPlace
    ? tagNames(version).find((t) => git(["rev-parse", "--verify", "--quiet", `refs/tags/${t}`]).ok)
    : undefined;
  const tag = held ?? `v${version}`;
  const flags = inPlace ? "-fa" : "-a";
  const made = git(["tag", flags, tag, "-m", `${name} ${version} build ${buildId}`]);
  if (!made.ok) {
    throw new Error(
      `The zip is built but tag ${tag} could not be created (${made.out || "git failed"}). ` +
        `Create it before uploading, or the next build will not know ${version} is taken.`
    );
  }
  const top = inPlace ? git(["rev-parse", "--show-toplevel"]) : undefined;
  if (top?.ok) {
    const scratch = join(top.out, ".scratch");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(
      join(scratch, "portal-pending.json"),
      `${JSON.stringify({
        script: name,
        version,
        tag,
        build: buildId,
        zip: join(top.out, ".build", `${name}.zip`),
        builtAt: new Date().toISOString(),
        step: "built in place; live file not swapped yet",
      })}\n`
    );
  }
  return tag;
}
