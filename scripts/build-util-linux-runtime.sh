#!/bin/sh
set -eu
test "$(id -u)" != 0
input=${1:?Pinned input directory required}
build=${2:?Fresh build directory required}
scripts=${3:?Source scripts required}
for path in "$input" "$build" "$scripts"; do case "$path" in /build/*) : ;; *) exit 2 ;; esac; done
test ! -e "$build"
mkdir -p "$build/proof" "$build/packages"
node --input-type=module - "$input" "$scripts" <<'VERIFY'
import {readFileSync} from 'node:fs';import{createHash}from'node:crypto';import{join}from'node:path';
const [input,scripts]=process.argv.slice(2),m=JSON.parse(readFileSync(join(scripts,'util-linux-runtime-sources.json')));
if(m.version!=='2.42.4-1'||m.files.length!==3)throw Error('Unexpected util-linux source');
for(const f of m.files){const b=readFileSync(join(input,f.name));if(b.length!==f.maxBytes||createHash('sha256').update(b).digest('hex')!==f.sha256)throw Error('Changed util-linux source');}
VERIFY
key="$scripts/util-linux-debian-8069606DEB246B28B2B8F9B4478B634428A36B72.asc"
printf '%s  %s\n' d65f4c80ade2619cbf8258bfebd5b1b58256c53b8655e50bb1f472433155de17 "$key" | sha256sum --check
gpg --batch --with-colons --show-keys "$key" > "$build/proof/maintainer-key.txt"
test "$(awk -F: '$1=="pub"{n++}END{print n}' "$build/proof/maintainer-key.txt")" = 1
test "$(awk -F: '$1=="fpr"{print $10;exit}' "$build/proof/maintainer-key.txt")" = CE0D46629AB0ABEA0B62F6F1757E6A301FE47299
gpg --batch --dearmor --output "$build/maintainer.gpg" "$key"
gpgv --keyring "$build/maintainer.gpg" --status-fd 1 "$input/util-linux_2.42.4-1.dsc" > "$build/proof/source-signature.status"
grep -Eq '^\[GNUPG:\] VALIDSIG 8069606DEB246B28B2B8F9B4478B634428A36B72 .* CE0D46629AB0ABEA0B62F6F1757E6A301FE47299$' "$build/proof/source-signature.status"
! grep -Eq 'EXPKEYSIG|KEYEXPIRED|REVKEYSIG|BADSIG' "$build/proof/source-signature.status"
dpkg-source -x "$input/util-linux_2.42.4-1.dsc" "$build/source"
cd "$build/source"
# Backport packaging to the existing Trixie build tools. Source and tests stay intact.
node --input-type=module - <<'PACKAGING'
import{readFileSync,writeFileSync}from'node:fs';import assert from'node:assert/strict';
let control=readFileSync('debian/control','utf8');
for(const [from,to] of [['debhelper (>= 14.1~)','debhelper (>= 13)'],['debhelper-compat (= 14)','debhelper-compat (= 13)'],['libselinux-dev','libselinux1-dev']]){assert(control.includes(from));control=control.replaceAll(from,to);}
writeFileSync('debian/control',control);
const old=readFileSync('debian/changelog','utf8');assert(old.startsWith('util-linux (2.42.4-1)'));
writeFileSync('debian/changelog',`util-linux (2.42.4-1+vaettir1) trixie; urgency=high\n\n  * Rebuild maintained security fixes for Trixie with debhelper 13.\n    Retain the complete upstream tests and Debian runtime configuration.\n\n -- Vaettir Runtime Build <runtime-build@skaldandstone.com>  Fri, 04 Dec 2026 00:00:00 +0000\n\n${old}`);
PACKAGING
for lib in libblkid.so.1 libmount.so.1 libsmartcols.so.1 libuuid.so.1 liblastlog2.so.2; do
  nm -D --defined-only "/usr/lib/x86_64-linux-gnu/$lib" | awk '{print $3}' | sort -u > "$build/proof/$lib.baseline"
done
timeout 1800 env DEB_BUILD_OPTIONS=parallel=4 dpkg-buildpackage -B -us -uc > "$build/proof/package-build.log" 2>&1 || {
  status=$?
  # Bounded diagnostics cannot replace or mask the original package failure.
  grep -n -B24 -A18 'FAILED' "$build/proof/package-build.log" | tail -c 65536 || true
  tail -c 32768 "$build/proof/package-build.log"
  exit "$status"
}
for package in bsdutils libblkid1 libmount1 libsmartcols1 libuuid1 mount util-linux liblastlog2-2 login; do
  binary_version=2.42.4-1+vaettir1
  if [ "$package" = login ]; then binary_version=4.16.0-2+really$binary_version; fi
  file="$build/${package}_${binary_version}_amd64.deb"
  test "$(dpkg-deb -f "$file" Package)" = "$package"
  version=$binary_version
  if [ "$package" = bsdutils ] || [ "$package" = login ]; then version=1:$version; fi
  test "$(dpkg-deb -f "$file" Version)" = "$version"
  dpkg-deb -x "$file" "$build/extracted"
  cp "$file" "$build/packages/"
done
for lib in libblkid.so.1 libmount.so.1 libsmartcols.so.1 libuuid.so.1 liblastlog2.so.2; do
  candidate="$build/extracted/usr/lib/x86_64-linux-gnu/$lib"
  nm -D --defined-only "$candidate" | awk '{print $3}' | sort -u > "$build/proof/$lib.candidate"
  test -z "$(comm -23 "$build/proof/$lib.baseline" "$build/proof/$lib.candidate")"
  readelf -d "$candidate" | grep -F "Library soname: [$lib]"
done
cp "$input/source-manifest.json" "$build/proof/"
sha256sum "$build/packages/"*.deb > "$build/proof/artifact-sha256.txt"
