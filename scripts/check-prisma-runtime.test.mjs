import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
const glibcArtifact = JSON.parse(readFileSync(new URL("./glibc-runtime-artifact.json", import.meta.url), "utf8"));
assert.equal(glibcArtifact.purpose, "glibc-native-packages");
assert.equal(glibcArtifact.runtimeEligible, false);
assert.equal(glibcArtifact.sourceManifestSha256, createHash("sha256").update(readFileSync(new URL("./glibc-runtime-sources.json", import.meta.url), "utf8").replaceAll("\r\n", "\n")).digest("hex"));

const nativeArtifacts = new Map(["openssl", "util-linux"].map((component) => {
  const artifact = JSON.parse(readFileSync(new URL(`./${component}-runtime-artifact.json`, import.meta.url), "utf8"));
  assert.equal(artifact.purpose, `${component}-native-packages`);
  assert.equal(artifact.runtimeEligible, false);
  assert.match(artifact.image, /^051722405355\.dkr\.ecr\.us-east-2\.amazonaws\.com\/vaettir-api@sha256:[a-f0-9]{64}$/);
  assert.equal(artifact.sourceManifestSha256, createHash("sha256").update(readFileSync(new URL(`./${component}-runtime-sources.json`, import.meta.url), "utf8").replaceAll("\r\n", "\n")).digest("hex"));
  assert.match(artifact.sourceCommit, /^[a-f0-9]{40}$/);
  assert.match(artifact.packageBuildLogSha256, /^[a-f0-9]{64}$/);
  return [`${component}-security`, artifact];
}));
assert.deepEqual(nativeArtifacts.get("util-linux-security").environment, {nonroot:true,network:"none",privileged:false,hostMounts:false,noNewPrivileges:true,suiteCounts:["368"]});
import {
  checkPrismaRuntime,
  prismaEngineTarget,
} from "./check-prisma-runtime.mjs";

test("native image targets require Linux and supported OpenSSL 3 architectures", () => {
  assert.equal(prismaEngineTarget("linux", "x64"), "debian-openssl-3.0.x");
  assert.equal(
    prismaEngineTarget("linux", "arm64"),
    "linux-arm64-openssl-3.0.x",
  );
  assert.throws(() => prismaEngineTarget("win32", "x64"), /requires Linux/);
  assert.throws(() => prismaEngineTarget("linux", "ia32"), /Unsupported/);
});

function smoke(overrides = {}) {
  return checkPrismaRuntime({
    platform: "linux",
    arch: "x64",
    resolveFiles: () => ({
      query: "/fixture/query.so.node",
      schema: "/fixture/schema-engine",
    }),
    loadNative: () => {},
    runSchema: () => ({
      status: 0,
      stdout: "schema-engine-cli 605197351a3c8bdd595af2d2a9bc3025bca48ea2\n",
    }),
    ...overrides,
  });
}

test("query native linking precedes bounded credential-free schema startup", () => {
  const calls = [];
  assert.equal(
    smoke({
      loadNative: (path) => calls.push(["query", path]),
      runSchema: (path, args, options) => {
        calls.push(["schema", path]);
        assert.deepEqual(args, ["--version"]);
        assert.equal(options.timeout, 10_000);
        assert.equal(options.maxBuffer, 8_192);
        assert.deepEqual(Object.keys(options.env).sort(), [
          "LANG",
          "LC_ALL",
          "PATH",
        ]);
        return {
          status: 0,
          stdout:
            "schema-engine-cli 605197351a3c8bdd595af2d2a9bc3025bca48ea2\n",
        };
      },
    }),
    "debian-openssl-3.0.x",
  );
  assert.deepEqual(calls, [
    ["query", "/fixture/query.so.node"],
    ["schema", "/fixture/schema-engine"],
  ]);
});

test("missing query libraries, schema failures, wrong output and timeout fail closed", () => {
  assert.throws(
    () =>
      smoke({
        loadNative: () => {
          throw new Error("missing libssl");
        },
      }),
    /missing libssl/,
  );
  for (const result of [
    { status: 1, stdout: "" },
    { status: 0, stdout: "not an engine" },
    { status: null, error: new Error("timeout") },
  ]) {
    assert.throws(
      () => smoke({ runSchema: () => result }),
      /bounded native startup/,
    );
  }
});

const checkpointParents = new Map([
  ["llvm-checkpoint-prepare", "llvm-build-inputs"],
  ["llvm-checkpoint-release-core", "llvm-checkpoint-prepare"],
  ["llvm-checkpoint-release-units", "llvm-checkpoint-release-core"],
  ["llvm-checkpoint-assertion-compile-1", "llvm-checkpoint-release-units"],
  [
    "llvm-checkpoint-assertion-compile-2",
    "llvm-checkpoint-assertion-compile-1",
  ],
  [
    "llvm-checkpoint-assertion-compile-3",
    "llvm-checkpoint-assertion-compile-2",
  ],
  ["llvm-checkpoint-final", "llvm-checkpoint-assertion-compile-3"],
]);
function assertPatchedPinnedStages(source, names, base) {
  const stages = [
    ...source.matchAll(
      /^FROM (\S+) AS (\S+)\r?\n([\s\S]*?)(?=^FROM |$(?![\s\S]))/gm,
    ),
  ];
  assert.deepEqual(
    stages.map((stage) => stage[2]),
    names,
  );
  const verifiedBaseStages = new Set();
  for (const [, image, name, content] of stages) {
    if (nativeArtifacts.has(name)) {
      assert.equal(image, nativeArtifacts.get(name).image);
      continue;
    }
    if (name === "glibc-security" && image === glibcArtifact.image) {
      assert.match(image, /^051722405355\.dkr\.ecr\.us-east-2\.amazonaws\.com\/vaettir-api@sha256:[a-f0-9]{64}$/);
      continue;
    }
    if (name === "glibc-runtime-artifact") {
      assert.equal(image, "scratch");
      assert.match(content, /vaettir.artifact-purpose="glibc-native-packages" vaettir.runtime-eligible="false"/);
      assert.equal((content.match(/COPY --from=glibc-security/g) ?? []).length, 2);
      continue;
    }
    if (checkpointParents.has(name)) {
      assert.equal(
        image,
        checkpointParents.get(name),
        "Checkpoint must inherit only its exact predecessor",
      );
      assert.ok(
        verifiedBaseStages.has(image),
        "Checkpoint predecessor must already be verified",
      );
      const phase = name.slice("llvm-checkpoint-".length);
      assert.match(
        content,
        new RegExp(
          `RUN sh /build/scripts/build-llvm-runtime\\.sh --phase ${phase}(?:[ \\r\\n])`,
        ),
      );
      if (phase === "prepare") {
        assert.match(
          content,
          /vaettir\.artifact-purpose="llvm-builder-checkpoint" vaettir\.runtime-eligible="false"/,
        );
        assert.doesNotMatch(content, /--predecessor-sha256/);
      } else {
        const previous = checkpointParents
          .get(name)
          .slice("llvm-checkpoint-".length);
        assert.ok(
          content.includes(
            `--predecessor-sha256 "$(node /build/scripts/native-llvm-checkpoint.mjs hash ${previous})"`,
          ),
          "Exact predecessor receipt hash must be supplied",
        );
      }
      verifiedBaseStages.add(name);
      continue;
    }
    if (
      name === "llvm-configure-only" ||
      name === "llvm-release-core-only" ||
      name === "llvm-build"
    ) {
      assert.equal(
        image,
        "llvm-build-inputs",
        `${name} must inherit only its exact maintained inputs`,
      );
      assert.ok(
        verifiedBaseStages.has(image),
        `${name} parent must already have verified pinned base/package gates`,
      );
      continue;
    }
    const expectedBase = typeof base === "function" ? base(name) : base;
    assert.equal(image, expectedBase, `${name} must retain the immutable base`);
    assert.match(
      content,
      /apt-get install[^\n]+openssl ca-certificates[^\n]+perl-base[^\n]+libpcre2-8-0/,
    );
    assert.match(
      content,
      /&& dpkg --compare-versions [^\n]+perl-base\)" ge '5\.40\.1-6\+deb13u1'/,
    );
    assert.match(
      content,
      /&& dpkg --compare-versions [^\n]+libpcre2-8-0\)" ge '10\.46-1~deb13u3'/,
    );
    const updates = [...content.matchAll(/apt-get update([^\n]*)/g)];
    assert.ok(updates.length > 0, `${name} must acquire package metadata`);
    for (const update of updates) assert.match(update[1], /--error-on=any/);
    verifiedBaseStages.add(name);
  }
}

test("image stages retain digest-pinned Trixie bases and patched Perl/OpenSSL before generation", () => {
  const api = readFileSync(
    new URL("../Dockerfile.api", import.meta.url),
    "utf8",
  );
  const web = readFileSync(
    new URL("../Dockerfile.web", import.meta.url),
    "utf8",
  );
  const base22 =
    "public.ecr.aws/docker/library/node:22-trixie-slim@sha256:b26b04c123d9ff8ab646ceb18b9d75a1173acf64b9a401094b906d27b29338d4";
  const base26 =
    "public.ecr.aws/docker/library/node:26-trixie-slim@sha256:e4db4c914bf8ad241bd24804fc25d272d89bad97e68cdc8a1414862790a02c39";
  const baseForStage = (name) => name === "sqlite-security" ? base22 : base26;
  for (const [source, names] of [
    [
      api,
      [
        "sqlite-security",
        "vendor-build",
        "node-brotli-security",
        "llvm-build-inputs",
        "llvm-configure-only",
        "llvm-release-core-only",
        "llvm-build",
        ...checkpointParents.keys(),
        "zlib-build",
        "git-openssl-build",
        "glibc-security",
        "glibc-runtime-artifact",
        "openssl-security", "util-linux-security",
        "runtime",
      ],
    ],
    [web, ["sqlite-security", "node-brotli-security", "native-build", "builder", "glibc-security", "openssl-security", "util-linux-security", "runtime"]],
  ]) {
    assertPatchedPinnedStages(source, names, baseForStage);
  }
  assert.doesNotMatch(api + web, /43ac6c60b8f89723/);
  for (const source of [api, web]) {
    assert.ok(
      source.indexOf("openssl ca-certificates") <
        source.indexOf("pnpm --filter @vaettir/db generate"),
    );
    assert.match(source, /perl-base\)" ge '5\.40\.1-6\+deb13u1'/);
    assert.match(
      source,
      /pnpm --filter @vaettir\/db generate \\\r?\n\s+&& node scripts\/check-prisma-runtime.mjs/,
    );
  }
  const runtime = web.split(/ AS runtime/)[1];
  assert.match(
    runtime,
    /apt-get install[^\n]+openssl ca-certificates perl-base/,
  );
  assert.match(runtime, /USER nextjs/);
});
test("derived LLVM stages reject unpinned, unrelated, forward and incompletely gated parents", () => {
  const source = readFileSync(
    new URL("../Dockerfile.api", import.meta.url),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const base22 =
    "public.ecr.aws/docker/library/node:22-trixie-slim@sha256:b26b04c123d9ff8ab646ceb18b9d75a1173acf64b9a401094b906d27b29338d4";
  const base26 =
    "public.ecr.aws/docker/library/node:26-trixie-slim@sha256:e4db4c914bf8ad241bd24804fc25d272d89bad97e68cdc8a1414862790a02c39";
  const baseForStage = (name) => name === "sqlite-security" ? base22 : base26;
  const names = [
    "sqlite-security",
    "vendor-build",
    "node-brotli-security",
    "llvm-build-inputs",
    "llvm-configure-only",
    "llvm-release-core-only",
    "llvm-build",
    ...checkpointParents.keys(),
    "zlib-build",
    "git-openssl-build",
    "glibc-security",
    "glibc-runtime-artifact",
    "openssl-security", "util-linux-security",
    "runtime",
  ];
  assertPatchedPinnedStages(source, names, baseForStage);
  for (const [name, parent] of checkpointParents) {
    for (const invalidParent of [
      "node:22-trixie-slim",
      "llvm-release-core-only",
      "vendor-build",
      "llvm-checkpoint-final",
    ]) {
      if (invalidParent === parent) continue;
      assert.throws(() =>
        assertPatchedPinnedStages(
          source.replace(
            `FROM ${parent} AS ${name}`,
            `FROM ${invalidParent} AS ${name}`,
          ),
          names,
          baseForStage,
        ),
      );
    }
  }
  assert.throws(() =>
    assertPatchedPinnedStages(
      source.replace(
        "--phase assertion-compile-2",
        "--phase assertion-compile-3",
      ),
      names,
      baseForStage,
    ),
  );
  assert.throws(() =>
    assertPatchedPinnedStages(
      source.replace("hash assertion-compile-3", "hash release-core"),
      names,
      baseForStage,
    ),
  );
  assert.throws(() =>
    assertPatchedPinnedStages(
      source.replace(
        'vaettir.runtime-eligible="false"\nRUN sh /build/scripts/build-llvm-runtime.sh --phase prepare',
        'vaettir.runtime-eligible="true"\nRUN sh /build/scripts/build-llvm-runtime.sh --phase prepare',
      ),
      names,
      baseForStage,
    ),
  );
  const inputs = source.match(
    /^FROM [^\n]+ AS llvm-build-inputs\r?\n[\s\S]*?(?=^FROM )/m,
  )?.[0];
  assert.ok(inputs);
  const mutateInputs = (transform) => source.replace(inputs, transform(inputs));
  for (const malformed of [
    source.replace(
      "FROM llvm-build-inputs AS llvm-release-core-only",
      "FROM node:22-trixie-slim AS llvm-release-core-only",
    ),
    source.replace(
      "FROM llvm-build-inputs AS llvm-release-core-only",
      "FROM llvm-build AS llvm-release-core-only",
    ),
    source.replace(
      "FROM llvm-build-inputs AS llvm-release-core-only",
      "FROM vendor-build AS llvm-release-core-only",
    ),
    source.replace(
      "FROM llvm-build-inputs AS llvm-configure-only",
      "FROM node:22-trixie-slim AS llvm-configure-only",
    ),
    source.replace(
      "FROM llvm-build-inputs AS llvm-configure-only",
      "FROM vendor-build AS llvm-configure-only",
    ),
    source.replace(
      "FROM llvm-build-inputs AS llvm-configure-only",
      "FROM llvm-build AS llvm-configure-only",
    ),
    source.replace(
      "FROM llvm-build-inputs AS llvm-build",
      "FROM llvm-configure-only AS llvm-build",
    ),
    source.replace(
      `${base26} AS llvm-build-inputs`,
      "node:22-trixie-slim AS llvm-build-inputs",
    ),
    source.replace("AS llvm-build-inputs", "AS unexpected-llvm-inputs"),
    source.replace(
      "&& dpkg --compare-versions",
      "&& dpkg --unverified-versions",
    ),
    mutateInputs((stage) =>
      stage.replace(
        "&& dpkg --compare-versions",
        "&& dpkg --unverified-versions",
      ),
    ),
    mutateInputs((stage) =>
      stage.replace('libpcre2-8-0)" ge', 'libpcre2-8-0)" unverified'),
    ),
    mutateInputs((stage) => stage.replace("5.40.1-6+deb13u1", "5.40.1-6")),
    mutateInputs((stage) => stage.replace("10.46-1~deb13u3", "10.46-1")),
    mutateInputs((stage) =>
      stage.replace("apt-get install", "apt-get suppressed-install"),
    ),
    mutateInputs((stage) =>
      stage.replace("apt-get update --error-on=any", "apt-get update"),
    ),
  ]) {
    assert.notEqual(malformed, source);
    assert.throws(() => assertPatchedPinnedStages(malformed, names, baseForStage));
  }
});

test("HTTPS backports are enabled only after CA bootstrap and updates fail closed", () => {
  const api = readFileSync(
    new URL("../Dockerfile.api", import.meta.url),
    "utf8",
  );
  const runtime = api.split(" AS runtime")[1];
  const trust = runtime.indexOf(
    "apt-get install -y --no-install-recommends ca-certificates",
  );
  const source = runtime.indexOf("COPY scripts/debian-backports.sources");
  assert.ok(trust >= 0 && trust < source);
  assert.match(runtime.slice(0, trust), /apt-get update --error-on=any/);
  assert.match(runtime.slice(source), /RUN apt-get update --error-on=any/);
  assert.doesNotMatch(
    runtime,
    /Verify-Peer=false|allow-unauthenticated|allow-insecure-repositories|trusted=yes/,
  );
  const backports = readFileSync(
    new URL("./debian-backports.sources", import.meta.url),
    "utf8",
  );
  assert.match(backports, /URIs: https:\/\/deb\.debian\.org\/debian/);
  assert.match(
    backports,
    /Signed-By: \/usr\/share\/keyrings\/debian-archive-keyring\.gpg/,
  );
});
