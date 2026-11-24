import { expect, test } from "bun:test";
import { hubIdentity } from "./index";

/*
 * Which build rendered the page.
 *
 * Two different v1.1 artefacts were published under one version string. The build id
 * already existed and was already stamped into the manifest — it was only ever shown on
 * the server console, which is not what a customer sends us. So the assertion here is that
 * a version with no build id behind it cannot be the whole line.
 */

const reader = (meta: Record<string, string>) => (_res: string, key: string, _i: number) =>
  meta[key] ?? null;

test("a released build names the version, the build id and the commit", () => {
  expect(
    hubIdentity(
      reader({ version: "1.2", tlib_build: "20261124-ab12cd34", tlib_commit: "3f9c1a2" }),
      "tLib"
    )
  ).toBe("tLib 1.2 · build 20261124-ab12cd34 (3f9c1a2)");
});

test("a stamped build with no commit still carries the build id", () => {
  expect(hubIdentity(reader({ version: "1.1", tlib_build: "20261028-6e6b22fa" }), "tLib")).toBe(
    "tLib 1.1 · build 20261028-6e6b22fa"
  );
});

test("a commit without a build id is not shown: it names a tree, not an artefact", () => {
  // `stampBuildId` writes the commit only alongside the id, so this combination means
  // somebody hand-edited a manifest. A bare commit in the footer would read as the
  // artefact's identity while naming something a customer cannot have downloaded.
  expect(hubIdentity(reader({ version: "1.2", tlib_commit: "3f9c1a2" }), "tLib")).toBe("tLib 1.2");
});

test("a source checkout has no stamp and prints the version alone", () => {
  expect(hubIdentity(reader({ version: "1.2" }), "tLib")).toBe("tLib 1.2");
});

test("an unreadable manifest is the wordmark, never a blank footer", () => {
  expect(hubIdentity(() => null, "tLib")).toBe("tLib");
  expect(
    hubIdentity(() => {
      throw new Error("native unavailable");
    }, "tLib")
  ).toBe("tLib");
});
