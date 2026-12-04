/**
 * The refusals, which are the whole point of the module — run twice, once under
 * a POSIX filesystem and once under a Windows one.
 *
 * Both shapes, in one suite, because this development machine is Windows and
 * most FiveM hosting is Linux containers: a suite that only proves the Windows
 * shape proves the half of the product nobody deploys. The two differ in ways
 * that matter to a containment check — separator, drive letters, and above all
 * case, since `/srv/tdb` and `/srv/tDB` are two directories on Linux and one on
 * Windows. `path.posix` and `path.win32` are the real implementations, so these
 * are not an imitation of the other platform.
 *
 * The filesystem is a map rather than real files, because the two cases that
 * matter most cannot be built portably on disk: a symlink pointing out of a
 * resource (needs privileges on Windows) and a path that is inside only *before*
 * `realpath`. Both are ordinary entries below.
 *
 * Every refusal here is mutation-proven by `scripts/mutate-spawn-gate.ts`: the
 * check is broken, exactly these assertions fail, and it is restored.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { posix, win32 } from "node:path";
import { type Caller, FAMILY } from "./catalog";
import type { Platform, Probes } from "./gate";
import { resolveSpawn } from "./gate";

/**
 * A test-only family member, so the gate's loader, prepend, env and per-program
 * cwd handling stay covered. tDB, the only shipped caller, uses none of them.
 */
const FIXTURE: Caller = {
  resource: "tFixture",
  author: "TIMMYG Studios",
  programs: [
    {
      id: "engine",
      paths: { win32: ["bin/win/engine/engine.exe"], linux: ["bin/linux/engine/engine"] },
      loaderDir: "bin/linux/engine/lib",
      cwd: ["", "bin/win/engine", "bin/linux/engine"],
      env: ["LD_LIBRARY_PATH"],
      invocations: [
        {
          label: "engine",
          head: [],
          flags: [
            { name: "--model", form: "value", value: "path" },
            { name: "--host", form: "value", value: "loopback" },
            { name: "--port", form: "value", value: "port" },
          ],
        },
      ],
    },
    {
      id: "helper",
      paths: { win32: ["bin/win/helper/helper.exe"], linux: ["bin/linux/helper/helper"] },
      loaderDir: "bin/linux/helper/lib",
      cwd: ["", "bin/win/helper", "bin/linux/helper"],
      env: ["LD_LIBRARY_PATH"],
      invocations: [
        {
          label: "helper",
          head: [],
          flags: [
            { name: "--model", form: "value", value: "path" },
            { name: "-f", form: "value", value: "path" },
          ],
        },
      ],
    },
    {
      id: "script",
      paths: { win32: ["bin/win/node.exe"], linux: ["bin/linux/node"] },
      prepend: ["bin/script.js"],
      cwd: [""],
      env: [],
      invocations: [
        {
          label: "script <resource path> <threads>",
          head: [{ val: "path" }, { val: "int" }],
          flags: [],
        },
        {
          label: "script <resource path> <threads> <mode>",
          head: [{ val: "path" }, { val: "int" }, { val: "word" }],
          flags: [],
        },
      ],
    },
  ],
};

beforeAll(() => {
  FAMILY.push(FIXTURE);
});

afterAll(() => {
  FAMILY.splice(FAMILY.indexOf(FIXTURE), 1);
});

interface Shape {
  label: string;
  platform: Platform;
  root: string;
  sep: string;
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
  /** Resource-relative, platform-correct, for building fixture keys. */
  at(...parts: string[]): string;
  /** The binary the catalog resolves to for each program on this platform. */
  pocketbase: string;
  engine: string;
  helper: string;
  node: string;
  script: string;
}

const POSIX: Shape = (() => {
  const root = "/opt/fxserver/resources/[tScripts]";
  const at = (...parts: string[]) => posix.join(root, ...parts);
  return {
    label: "posix",
    platform: "linux",
    root,
    sep: posix.sep,
    join: posix.join,
    resolve: posix.resolve,
    at,
    pocketbase: at("tDB/.runtime/pocketbase-linux"),
    engine: at("tFixture/bin/linux/engine/engine"),
    helper: at("tFixture/bin/linux/helper/helper"),
    node: at("tFixture/bin/linux/node"),
    script: at("tFixture/bin/script.js"),
  };
})();

const WINDOWS: Shape = (() => {
  const root = "C:\\fxserver\\resources\\[tScripts]";
  const at = (...parts: string[]) => win32.join(root, ...parts);
  return {
    label: "windows",
    platform: "win32",
    root,
    sep: win32.sep,
    join: win32.join,
    resolve: win32.resolve,
    at,
    pocketbase: at("tDB\\.runtime\\pocketbase-win.exe"),
    engine: at("tFixture\\bin\\win\\engine\\engine.exe"),
    helper: at("tFixture\\bin\\win\\helper\\helper.exe"),
    node: at("tFixture\\bin\\win\\node.exe"),
    script: at("tFixture\\bin\\script.js"),
  };
})();

/** Everything that exists, mapped to where it really resolves. */
function filesystem(shape: Shape): Record<string, string> {
  const self = (p: string) => [p, p] as const;
  const entries: (readonly [string, string])[] = [
    self(shape.at("tDB")),
    self(shape.pocketbase),
    self(shape.at("tFixture")),
    self(shape.engine),
    self(shape.helper),
    self(shape.node),
    self(shape.script),
    self(shape.join(shape.engine, "..")),
    self(shape.join(shape.helper, "..")),
    // Somewhere outside every resource, for the symlink-escape cases.
    [
      shape.platform === "win32" ? "C:\\Windows\\System32\\cmd.exe" : "/bin/sh",
      shape.platform === "win32" ? "C:\\Windows\\System32\\cmd.exe" : "/bin/sh",
    ],
  ];
  return Object.fromEntries(entries);
}

const OUTSIDE = (shape: Shape) =>
  shape.platform === "win32" ? "C:\\Windows\\System32\\cmd.exe" : "/bin/sh";

function probesFor(shape: Shape, overrides: Partial<Probes> = {}): Probes {
  const real = filesystem(shape);
  return {
    resourcePath: (resource) => (real[shape.at(resource)] ? shape.at(resource) : ""),
    realpath: (target) => {
      const resolved = real[target];
      if (!resolved) throw new Error(`ENOENT: ${target}`);
      return resolved;
    },
    // Directories are not files; everything else in the map is.
    isFile: (target) => Boolean(real[target]) && !isDirectory(shape, target),
    sha256: () => "0".repeat(64),
    authors: () => ["Tommy Johnston", "TIMMYG Studios"],
    platform: () => shape.platform,
    join: shape.join,
    resolve: shape.resolve,
    sep: shape.sep,
    ...overrides,
  };
}

/**
 * The same probes with extra files bolted on, for layouts no release has yet.
 *
 * The bundled loader is the case this exists for. It cannot go in
 * `filesystem()`: putting it there would make loader-exec the default for every
 * engine assertion in this file, and the fact under test is that *both* forms
 * are reachable — direct-exec is what every glibc host does today and must keep
 * doing, so it has to stay the behaviour of the unmodified fixture.
 */
function probesPlus(
  shape: Shape,
  extra: Record<string, string>,
  directories: string[] = [],
  overrides: Partial<Probes> = {}
): Probes {
  const real = { ...filesystem(shape), ...extra };
  return {
    resourcePath: (resource) => (real[shape.at(resource)] ? shape.at(resource) : ""),
    realpath: (target) => {
      const resolved = real[target];
      if (!resolved) throw new Error(`ENOENT: ${target}`);
      return resolved;
    },
    isFile: (target) =>
      Boolean(real[target]) && !isDirectory(shape, target) && !directories.includes(target),
    sha256: () => "0".repeat(64),
    authors: () => ["Tommy Johnston", "TIMMYG Studios"],
    platform: () => shape.platform,
    join: shape.join,
    resolve: shape.resolve,
    sep: shape.sep,
    ...overrides,
  };
}

/** The fixture directories, so `isFile` can say no to them. */
function isDirectory(shape: Shape, target: string): boolean {
  return (
    target === shape.at("tDB") ||
    target === shape.at("tFixture") ||
    target === shape.join(shape.engine, "..") ||
    target === shape.join(shape.helper, "..")
  );
}

const SERVE = [
  "serve",
  "--http=127.0.0.1:8090",
  "--dir",
  ".runtime/pb_data",
  "--hooksDir=pb_hooks",
];

type Answer = { error: string } & {
  binary: string;
  argv: string[];
  cwd: string;
  loggable: string[];
};

for (const shape of [POSIX, WINDOWS]) {
  const probes = (overrides: Partial<Probes> = {}) => probesFor(shape, overrides);

  describe(`${shape.label}: caller identity`, () => {
    it("admits a declared first-party caller", () => {
      const plan = resolveSpawn("tDB", { program: "pocketbase", args: SERVE }, probes());
      expect(plan).not.toHaveProperty("error");
    });

    it("refuses a resource that is not in the family", () => {
      const plan = resolveSpawn("tCAD", { program: "pocketbase", args: SERVE }, probes());
      expect((plan as Answer).error).toContain("not in tLib's spawn family");
    });

    it("refuses when the engine cannot name the caller", () => {
      const plan = resolveSpawn("", { program: "pocketbase", args: SERVE }, probes());
      expect((plan as Answer).error).toContain("could not be identified");
    });

    it("refuses a program another family member declares", () => {
      // Membership is per program, not per family, or the consolidation would
      // hand every caller every binary.
      const plan = resolveSpawn("tDB", { program: "engine", args: [] }, probes());
      expect((plan as Answer).error).toContain("may not run");
    });
  });

  describe(`${shape.label}: author metadata`, () => {
    it("warns but still allows when the manifest author differs", () => {
      const plan = resolveSpawn(
        "tDB",
        { program: "pocketbase", args: SERVE },
        probes({ authors: () => ["someone else"] })
      );
      expect(plan).not.toHaveProperty("error");
      expect((plan as { authorWarning?: string }).authorWarning).toContain("someone else");
    });

    it("is silent when it matches", () => {
      const plan = resolveSpawn("tDB", { program: "pocketbase", args: SERVE }, probes());
      expect((plan as { authorWarning?: string }).authorWarning).toBeUndefined();
    });
  });

  describe(`${shape.label}: program resolution`, () => {
    it("picks the binary for this platform, from the catalog", () => {
      // The names differ per platform — `pocketbase-win.exe` against
      // `pocketbase-linux`, matching what tDB's fetch-runtime.ts writes — and the
      // caller never says which.
      expect(
        (resolveSpawn("tDB", { program: "pocketbase", args: SERVE }, probes()) as Answer).binary
      ).toBe(shape.pocketbase);
      expect(
        (resolveSpawn("tFixture", { program: "engine", args: [] }, probes()) as Answer).binary
      ).toBe(shape.engine);
    });

    it("refuses a program whose file is missing from the resource", () => {
      const plan = resolveSpawn(
        "tFixture",
        { program: "engine", args: [] },
        probes({ isFile: () => false })
      );
      expect((plan as Answer).error).toContain("not present inside tFixture");
    });
  });

  describe(`${shape.label}: containment`, () => {
    it("refuses a binary that resolves outside the resource", () => {
      // A textual prefix test passes this; realpath on both sides does not.
      const real = filesystem(shape);
      const plan = resolveSpawn(
        "tDB",
        { program: "pocketbase", args: SERVE },
        probes({
          realpath: (target) =>
            target === shape.pocketbase ? OUTSIDE(shape) : (real[target] ?? ""),
        })
      );
      expect((plan as Answer).error).toContain("not present inside tDB");
    });

    it("refuses a cwd that escapes through ..", () => {
      const plan = resolveSpawn(
        "tFixture",
        { program: "helper", args: [], cwd: "../tDB" },
        probes()
      );
      expect((plan as Answer).error).toContain("may only run in");
    });

    it("refuses a declared cwd that resolves outside the resource", () => {
      // The name is on the program's list, so the string check passes; the
      // realpath check is what stops it.
      const real = filesystem(shape);
      const elsewhere = shape.platform === "win32" ? "C:\\Windows" : "/etc";
      const plan = resolveSpawn(
        "tFixture",
        { program: "helper", args: [], cwd: "bin/win/helper" },
        probes({
          realpath: (target) =>
            target === shape.join(shape.helper, "..") ? elsewhere : (real[target] ?? ""),
        })
      );
      // On Linux the declared cwd for helper is the linux directory, so the
      // win-named one is refused by the allowlist first. Either refusal is
      // correct; what must never happen is acceptance.
      expect(plan).toHaveProperty("error");
    });

    it("refuses a cwd another program declares", () => {
      const plan = resolveSpawn(
        "tFixture",
        {
          program: "helper",
          args: [],
          cwd: `bin/${shape.platform === "win32" ? "win" : "linux"}/engine`,
        },
        probes()
      );
      expect((plan as Answer).error).toContain("may only run in");
    });

    it('treats cwd "" as the resource root, not as "not supplied"', () => {
      // Load-bearing and wrong once: PocketBase's `--hooksDir=pb_hooks` is
      // relative to tDB's root, and running it from `.runtime/` instead makes
      // every hook silently fail to load.
      const root = resolveSpawn("tDB", { program: "pocketbase", args: SERVE, cwd: "" }, probes());
      expect((root as Answer).cwd).toBe(shape.at("tDB"));

      const omitted = resolveSpawn("tDB", { program: "pocketbase", args: SERVE }, probes());
      expect((omitted as Answer).cwd).toBe(shape.join(shape.pocketbase, ".."));
    });
  });

  describe(`${shape.label}: argument shapes`, () => {
    it("accepts a declared invocation and echoes it verbatim", () => {
      const plan = resolveSpawn("tDB", { program: "pocketbase", args: SERVE }, probes());
      expect((plan as Answer).argv).toEqual(SERVE);
    });

    it("refuses an undeclared flag", () => {
      const plan = resolveSpawn(
        "tDB",
        { program: "pocketbase", args: ["serve", "--exec=/bin/sh"] },
        probes()
      );
      expect((plan as Answer).error).toContain("not a declared way of running");
    });

    it("refuses a second command appended after a valid one", () => {
      const plan = resolveSpawn(
        "tDB",
        { program: "pocketbase", args: ["serve", ";", "/bin/sh"] },
        probes()
      );
      expect(plan).toHaveProperty("error");
    });

    it("refuses a non-loopback bind address", () => {
      // An engine that can be told to bind 0.0.0.0 is an unauthenticated server
      // on the open internet.
      const plan = resolveSpawn(
        "tDB",
        { program: "pocketbase", args: ["serve", "--http=0.0.0.0:8090"] },
        probes()
      );
      expect(plan).toHaveProperty("error");
    });

    it("refuses a non-loopback --host", () => {
      const plan = resolveSpawn(
        "tFixture",
        { program: "engine", args: ["--host", "0.0.0.0", "--port", "8181"] },
        probes()
      );
      expect(plan).toHaveProperty("error");
    });

    it("refuses a port outside the range", () => {
      const plan = resolveSpawn(
        "tFixture",
        { program: "engine", args: ["--port", "99999"] },
        probes()
      );
      expect(plan).toHaveProperty("error");
    });

    it("refuses a value carrying a NUL", () => {
      const plan = resolveSpawn(
        "tDB",
        { program: "pocketbase", args: ["serve", "--dir=pb\0/etc"] },
        probes()
      );
      expect(plan).toHaveProperty("error");
    });

    it("refuses a subcommand in a position the shape does not have one", () => {
      // `admin@x.com` is a valid email, but only after `superuser upsert`.
      const plan = resolveSpawn(
        "tDB",
        { program: "pocketbase", args: ["admin@x.com", "hunter2"] },
        probes()
      );
      expect(plan).toHaveProperty("error");
    });

    it("keeps the superuser password out of the loggable form", () => {
      const plan = resolveSpawn(
        "tDB",
        {
          program: "pocketbase",
          args: ["superuser", "upsert", "admin@localhost.local", "s3cr3t-p4ss"],
        },
        probes()
      );
      expect((plan as Answer).argv).toContain("s3cr3t-p4ss");
      expect((plan as Answer).loggable.join(" ")).not.toContain("s3cr3t-p4ss");
    });

    it("refuses a repeated flag", () => {
      const plan = resolveSpawn(
        "tDB",
        { program: "pocketbase", args: ["serve", "--dir", "a", "--dir", "b"] },
        probes()
      );
      expect(plan).toHaveProperty("error");
    });

    it("refuses args that are not strings", () => {
      const plan = resolveSpawn(
        "tDB",
        { program: "pocketbase", args: ["serve", 5] as unknown },
        probes()
      );
      expect((plan as Answer).error).toContain("array of strings");
    });
  });

  describe(`${shape.label}: environment`, () => {
    it("allows a declared variable", () => {
      const plan = resolveSpawn(
        "tFixture",
        { program: "helper", args: [], env: { LD_LIBRARY_PATH: "/x" } },
        probes()
      );
      expect((plan as unknown as { env: Record<string, string> }).env.LD_LIBRARY_PATH).toBe("/x");
    });

    it("refuses an undeclared variable", () => {
      // LD_PRELOAD into a process tLib spawns is code execution with the
      // containment rule intact, which is why this is a list and not a filter.
      const plan = resolveSpawn(
        "tFixture",
        { program: "helper", args: [], env: { LD_PRELOAD: "/tmp/x.so" } },
        probes()
      );
      expect((plan as Answer).error).toContain("may not set LD_PRELOAD");
    });
  });

  describe(`${shape.label}: catalog-supplied paths (prepend)`, () => {
    const SCRIPT_ARGS = [shape.at("tFixture"), "4", "fast"];

    it("puts the script tLib chose in front of the caller's arguments", () => {
      const plan = resolveSpawn("tFixture", { program: "script", args: SCRIPT_ARGS }, probes());
      expect((plan as Answer).binary).toBe(shape.node);
      expect((plan as Answer).argv).toEqual([shape.script, ...SCRIPT_ARGS]);
    });

    it("refuses when the script is not where the catalog says", () => {
      // Running the interpreter without its script drops it into a REPL
      // reading the server's stdin.
      const real = filesystem(shape);
      const plan = resolveSpawn(
        "tFixture",
        { program: "script", args: SCRIPT_ARGS },
        probes({ isFile: (t) => Boolean(real[t]) && !t.endsWith(".js") && !isDirectory(shape, t) })
      );
      expect((plan as Answer).error).toContain("script.js");
    });

    it("will not let the caller supply a script of its own", () => {
      const plan = resolveSpawn(
        "tFixture",
        { program: "script", args: [OUTSIDE(shape), "1"] },
        probes()
      );
      expect((plan as Answer).argv[0]).toBe(shape.script);
    });

    it("refuses a script invocation with an undeclared extra argument", () => {
      const plan = resolveSpawn(
        "tFixture",
        { program: "script", args: [...SCRIPT_ARGS, "--inspect-brk"] },
        probes()
      );
      expect(plan).toHaveProperty("error");
    });
  });

  /**
   * Loader-exec against direct-exec: two right answers, not a feature with an
   * off switch.
   *
   * An upstream engine that ships one glibc-linked Linux x64 build fails the
   * exec before `main` on a musl or old-glibc host, naming the *binary* — which
   * reads as a corrupt download. The fix bundles glibc's loader and libraries
   * inside the resource.
   *
   * **The fixture without a loader is what every glibc host does**: the
   * direct-exec assertions are not optional here.
   */
  describe(`${shape.label}: the bundled loader`, () => {
    const ENGINE_ARGS = [
      "--model",
      "/srv/models/engine.bin",
      "--host",
      "127.0.0.1",
      "--port",
      "18291",
    ];
    const engineDir = shape.join(shape.engine, "..");
    const libDir = shape.join(engineDir, "lib");
    const loaderPath = shape.join(libDir, "ld-linux-x86-64.so.2");
    const bundle = { [libDir]: libDir, [loaderPath]: loaderPath };

    const engine = (p: Probes) =>
      resolveSpawn("tFixture", { program: "engine", args: ENGINE_ARGS }, p);

    it("execs the binary directly when the release carries no loader", () => {
      const plan = engine(probes());
      expect((plan as Answer).binary).toBe(shape.engine);
      expect((plan as Answer).argv).toEqual(ENGINE_ARGS);
    });

    it("execs directly when the loader directory is there but empty", () => {
      // A bundle step that ran and produced nothing, or a zip that dropped the
      // only file in the directory. Starting the engine the old way beats
      // refusing to start it at all.
      const plan = engine(probesPlus(shape, { [libDir]: libDir }, [libDir]));
      expect((plan as Answer).binary).toBe(shape.engine);
      expect((plan as Answer).argv).toEqual(ENGINE_ARGS);
    });

    it("ignores a loader sitting beside a program that declares no loaderDir", () => {
      // tDB's runtime is fetched on the host that will run it, so PocketBase
      // has no loaderDir and a `lib/` appearing next to it means nothing. The
      // catalog decides this, not the filesystem.
      const tdbLib = shape.join(shape.pocketbase, "..", "lib");
      const tdbLoader = shape.join(tdbLib, "ld-linux-x86-64.so.2");
      const plan = resolveSpawn(
        "tDB",
        { program: "pocketbase", args: SERVE },
        probesPlus(shape, { [tdbLib]: tdbLib, [tdbLoader]: tdbLoader }, [tdbLib])
      );
      expect((plan as Answer).binary).toBe(shape.pocketbase);
      expect((plan as Answer).argv).toEqual(SERVE);
    });

    if (shape.platform === "linux") {
      it("execs through the bundled loader when one is present", () => {
        const plan = engine(probesPlus(shape, bundle, [libDir]));
        expect((plan as Answer).binary).toBe(loaderPath);
        expect((plan as Answer).argv).toEqual([
          "--library-path",
          `${libDir}:${engineDir}`,
          shape.engine,
          ...ENGINE_ARGS,
        ]);
      });

      it("puts the engine's own directory on the library path too", () => {
        // `--library-path` REPLACES LD_LIBRARY_PATH; an engine's dlopen'd
        // backends live beside the binary, not in the bundle.
        const argv = (engine(probesPlus(shape, bundle, [libDir])) as Answer).argv;
        expect(argv[1]).toBe(`${libDir}:${engineDir}`);
      });

      it("logs the loader form rather than the plain command", () => {
        const plan = engine(probesPlus(shape, bundle, [libDir])) as Answer;
        expect(plan.loggable).toEqual(plan.argv);
      });

      it("still refuses an argument the invocation does not declare", () => {
        // The loader is prepended after the argument matching, so it cannot
        // become a way past it.
        const plan = resolveSpawn(
          "tFixture",
          { program: "engine", args: [...ENGINE_ARGS, "--rpc", "0.0.0.0:1"] },
          probesPlus(shape, bundle, [libDir])
        );
        expect(plan).toHaveProperty("error");
      });

      it("execs directly when the loader resolves outside the resource", () => {
        // A symlink inside the shipped tree pointing at /bin/sh. The binary is
        // already proven contained, so falling back is safe — and refusing
        // would let a planted symlink stop a working engine from starting.
        const real = { ...filesystem(shape), ...bundle };
        const plan = engine(
          probesPlus(shape, bundle, [libDir], {
            realpath: (target) => {
              if (target === loaderPath) return OUTSIDE(shape);
              const resolved = real[target];
              if (!resolved) throw new Error(`ENOENT: ${target}`);
              return resolved;
            },
          })
        );
        expect((plan as Answer).binary).toBe(shape.engine);
        expect((plan as Answer).argv).toEqual(ENGINE_ARGS);
      });

      it("covers every program that declares a loaderDir, not only the first", () => {
        const helperLib = shape.join(shape.helper, "..", "lib");
        const helperLoader = shape.join(helperLib, "ld-linux-x86-64.so.2");
        const plan = resolveSpawn(
          "tFixture",
          { program: "helper", args: ["--model", "/srv/models/helper.bin", "-f", "/tmp/out.wav"] },
          probesPlus(shape, { [helperLib]: helperLib, [helperLoader]: helperLoader }, [helperLib])
        );
        expect((plan as Answer).binary).toBe(helperLoader);
        expect((plan as Answer).argv[2]).toBe(shape.helper);
      });
    } else {
      it("ignores a bundled loader on Windows", () => {
        // There is no `lib/` on a Windows release and an `ld-linux-*.so.2`
        // there would be a mistake, not an instruction. The gate branches on
        // the platform, so this cannot be reached by shipping the wrong file.
        const plan = engine(probesPlus(shape, bundle, [libDir]));
        expect((plan as Answer).binary).toBe(shape.engine);
        expect((plan as Answer).argv).toEqual(ENGINE_ARGS);
      });
    }
  });

  describe(`${shape.label}: pinning`, () => {
    it("enforces a sha256 when a program declares one", async () => {
      const { FAMILY } = await import("./catalog");
      const pocketbase = FAMILY.find((c) => c.resource === "tDB")?.programs[0];
      if (!pocketbase) throw new Error("catalog changed shape");
      pocketbase.sha256 = ["a".repeat(64)];
      try {
        const plan = resolveSpawn("tDB", { program: "pocketbase", args: SERVE }, probes());
        expect((plan as Answer).error).toContain("does not match its pin");
        const ok = resolveSpawn(
          "tDB",
          { program: "pocketbase", args: SERVE },
          probes({ sha256: () => "A".repeat(64) })
        );
        expect(ok).not.toHaveProperty("error");
      } finally {
        pocketbase.sha256 = undefined;
      }
    });
  });
}

/**
 * Case is where the two platforms genuinely disagree, so it gets its own block.
 *
 * `/opt/.../tdb` and `/opt/.../tDB` are different directories on Linux, the
 * same one on Windows — case-folding the comparison would accept a different
 * Linux directory while weakening the Windows check too.
 */
describe("case sensitivity", () => {
  it("refuses a binary whose real path differs from the root only in case", () => {
    const shape = POSIX;
    const real = filesystem(shape);
    // A real file, at a real path, that is a DIFFERENT directory on Linux.
    // `isFile` says yes to it deliberately: if it did not, the test would pass
    // for the wrong reason — "no such file" rather than "not inside tDB" — and a
    // case-folded prefix comparison would sail through it. Mutation-proven.
    const folded = shape.at("tdb/.runtime/pocketbase-linux");
    const plan = resolveSpawn(
      "tDB",
      { program: "pocketbase", args: SERVE },
      probesFor(shape, {
        realpath: (target) => {
          if (target === shape.pocketbase) return folded;
          if (target === folded) return folded;
          const resolved = real[target];
          if (!resolved) throw new Error(`ENOENT: ${target}`);
          return resolved;
        },
        isFile: (target) =>
          target === folded || (Boolean(real[target]) && !isDirectory(shape, target)),
      })
    );
    expect((plan as Answer).error).toContain("not present inside tDB");
  });

  it("accepts the same fixture when the case actually matches", () => {
    const plan = resolveSpawn("tDB", { program: "pocketbase", args: SERVE }, probesFor(POSIX));
    expect(plan).not.toHaveProperty("error");
  });
});

/**
 * A resource folder that is a junction, as 305RP's `[tScripts]` is.
 *
 * FXServer answers a file read only under a path it mounted as a resource; the
 * real path behind the junction is no device at all. The gate used to resolve
 * the binary from the junction's real path, so every read failed there and an
 * installed binary was reported "not present".
 */
for (const shape of [POSIX, WINDOWS]) {
  describe(`${shape.label}: a resource folder that is a junction`, () => {
    const mounted = shape.at("tFixture");
    const real =
      shape.platform === "win32"
        ? win32.join("D:", "Dev", "FiveM", "scripts", "tFixture")
        : "/home/dev/scripts/tFixture";
    const helperTail = shape.helper.slice(mounted.length);
    const helperDir = shape.join(shape.helper, "..");

    function junctionProbes(pointsOut = false): Probes {
      const insideMount = (target: string) =>
        target === mounted || target.startsWith(mounted + shape.sep);
      const noDevice = (target: string) => {
        if (!insideMount(target)) {
          throw new Error(
            `Filesystem permission check for fs.read on '${target}' - no device found`
          );
        }
      };
      return probesFor(shape, {
        resourcePath: (resource) => (resource === "tFixture" ? mounted : ""),
        realpath: (target) => {
          noDevice(target);
          if (target === mounted) return real;
          if (target === shape.helper) return pointsOut ? OUTSIDE(shape) : real + helperTail;
          if (target === helperDir) return real + helperDir.slice(mounted.length);
          throw new Error(`ENOENT: ${target}`);
        },
        isFile: (target) => {
          noDevice(target);
          return target === shape.helper;
        },
      });
    }

    it("resolves the binary and runs it from the mounted path", () => {
      const cwd = `bin/${shape.platform === "win32" ? "win" : "linux"}/helper`;
      const plan = resolveSpawn("tFixture", { program: "helper", args: [], cwd }, junctionProbes());
      expect(plan).not.toHaveProperty("error");
      expect((plan as Answer).binary).toBe(shape.helper);
      expect((plan as Answer).cwd).toBe(helperDir);
    });

    it("still refuses a link inside it that points out of the resource", () => {
      const plan = resolveSpawn("tFixture", { program: "helper", args: [] }, junctionProbes(true));
      expect((plan as Answer).error).toContain("not present inside tFixture");
    });
  });
}
