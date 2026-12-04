# Utility security packages

`Dockerfile.util-linux-security` prepares the pinned Debian source and build tools.
Run its command as `node` in an ordinary Docker container with `--network none`
and `--security-opt no-new-privileges=true`, without host mounts or extra
capabilities. BuildKit's process environment differs from a normal container and
caused upstream process/lock tests to fail. Running tests as root is invalid:
the upstream non-root harness ignores them.

The package builder verifies the source signature and file hashes, runs Debian's
complete package build with its test suite, checks retained library exports and
SONAMEs, and hashes the seven runtime packages. No `nocheck` or test edits apply.
Upstream's supported skips remain visible in the package-build log.

Publish only after container exit zero, the complete suite passes, all seven
package hashes match, and the container inspection confirms the restrictions
above. Retain `package-build.log`, source signature, ABI proof and the build's
source commit/archive hash with the packages. The artifact is a scratch image
containing `/build/native/packages` and `/build/native/proof`; it cannot run the app.

Both application Dockerfiles pin the resulting artifact by digest. Final image
builds still verify package hashes, installed versions, dpkg file integrity,
native library loading, application tests and vulnerability scans.
