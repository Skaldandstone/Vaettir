// Install the pinned upstream parser fix without changing Debian package metadata.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
const digest = "0adc8e641a3b126b977b17c938a0b49e89935d8453880f012ca5c551c0b0060f";
const hash = data => createHash("sha256").update(data).digest("hex");
const mode = process.argv[2];
assert.ok(["install", "verify"].includes(mode));
const source = "/usr/share/vaettir/cpan-yaml/YAML.pm";
const fixed = readFileSync(source);
assert.equal(hash(fixed), digest);
const paths = new Set();
function walk(path) {
  if (!existsSync(path)) return;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.isFile() && file.endsWith("/CPAN/Meta/YAML.pm")) paths.add(realpathSync(file));
  }
}
for (const path of ["/usr/share/perl", "/usr/share/perl5", "/usr/lib/x86_64-linux-gnu/perl", "/usr/lib/x86_64-linux-gnu/perl-base", "/usr/local/lib"]) walk(path);
if (process.argv.includes("--required")) assert.ok(paths.size, "API must retain the Perl parser");
for (const path of paths) {
  if (mode === "install") writeFileSync(path, fixed);
  assert.equal(hash(readFileSync(path)), digest, path);
}
if (paths.size) {
  const output = execFileSync("perl", ["-MCPAN::Meta::YAML", "-e", "die $CPAN::Meta::YAML::VERSION unless $CPAN::Meta::YAML::VERSION eq '0.021'; print $INC{'CPAN/Meta/YAML.pm'}"], { timeout: 10000, encoding: "utf8" });
  assert.ok(paths.has(realpathSync(output)), "Perl must resolve a verified installed copy");
  // Adversarial whitespace input is parsed under an external time limit.
  execFileSync("perl", ["-MCPAN::Meta::YAML", "-e", "my $s='x'.(' ' x 1000000).'z'; my $v=CPAN::Meta::YAML->read_string('---'.chr(10).'key: '.$s.chr(10)); die 'scalar mismatch' unless $v && $v->[0]{key} eq $s;"], { timeout: 5000 });
} else {
  // Minimal web Perl must not resolve an uninspected parser elsewhere in @INC.
  execFileSync("perl", ["-e", "eval { require CPAN::Meta::YAML }; die 'Unexpected parser' unless index($@, q{Can't locate CPAN/Meta/YAML.pm}) >= 0;"], { timeout: 10000 });
}
const proof = { component: "CPAN::Meta::YAML", version: "0.021", sha256: digest, paths: [...paths].sort(), absent: paths.size === 0 };
if (mode === "install") {
  mkdirSync("/usr/share/vaettir/cpan-yaml", { recursive: true });
  writeFileSync("/usr/share/vaettir/cpan-yaml/installed-proof.json", JSON.stringify(proof, null, 2) + "\n");
} else assert.deepEqual(JSON.parse(readFileSync("/usr/share/vaettir/cpan-yaml/installed-proof.json", "utf8")), proof);
console.log(JSON.stringify(proof));
