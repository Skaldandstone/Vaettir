#!/bin/sh
set -eu
case ${1:?Specify packages or installed} in
  packages)
    while read -r checksum source; do
      file=${source##*/}
      case "$file" in *_2.42.4-1+vaettir1_amd64.deb|login_4.16.0-2+really2.42.4-1+vaettir1_amd64.deb) : ;; *) exit 1 ;; esac
      printf '%s  %s\n' "$checksum" "/tmp/vaettir-util-linux/$file" | sha256sum --check
    done < /usr/share/vaettir/util-linux/artifact-sha256.txt
    ;;
  installed)
    for package in bsdutils libblkid1 libmount1 libsmartcols1 libuuid1 mount util-linux liblastlog2-2 login; do
      version=2.42.4-1+vaettir1
      if [ "$package" = bsdutils ]; then version=1:$version; fi
      if [ "$package" = login ]; then version=1:4.16.0-2+really$version; fi
      test "$(dpkg-query -W -f='${Version}' "$package")" = "$version"
      test -z "$(dpkg --verify "$package")"
    done
    # Reject any overlooked binary from the old source package, including companions.
    dpkg-query -W -f='${source:Package} ${source:Version}\n' | awk '$1=="util-linux" && $2!="2.42.4-1+vaettir1" {bad=1} END {exit bad}'
    for command in findmnt lsblk mount blkid; do
      "$command" --version | grep '2.42.4'
      ! ldd "$(command -v "$command")" | grep 'not found'
    done
    ;;
  *) exit 2 ;;
esac
