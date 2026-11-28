#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
status=0
for t in client usage; do
  mkdir "$tmp/$t"
  XDG_CONFIG_HOME="$tmp/$t" gjs -m "$here/$t.test.js" || status=1
done
exit $status
