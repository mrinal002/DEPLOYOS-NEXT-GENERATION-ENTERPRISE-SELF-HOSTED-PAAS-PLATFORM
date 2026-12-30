#!/usr/bin/env bash
# Creates the files of a release in ./release. Usage: package.sh VERSION IMAGE_PREFIX BUNDLE_URL
set -euo pipefail
cd "$(dirname "$0")/.."
version=${1:?version} prefix=${2:?image prefix} url=${3:?bundle address}
mkdir -p release .tmp/bundle/scripts
cp docker-compose.yml .tmp/bundle/; cp -r infrastructure .tmp/bundle/; cp .env.example CHANGELOG.md .tmp/bundle/
for f in lib install deployos health-check firewall backup restore upgrade uninstall worker-install worker-remove; do cp "scripts/$f.sh" .tmp/bundle/scripts/; done
printf '%s\n' "$version" > .tmp/bundle/VERSION; printf '%s\n' "$prefix" > .tmp/bundle/IMAGE_PREFIX
tar -C .tmp/bundle --owner=0 --group=0 -czf release/deployos.tar.gz .
(cd release && sha256sum deployos.tar.gz > deployos.tar.gz.sha256)
sed "s|^BUNDLE_URL=.*|BUNDLE_URL=\${DEPLOYOS_BUNDLE_URL:-$url}|" scripts/install.sh > release/install.sh
# The notes are this version's section of the changelog.
awk -v v="${version#v}" '/^## /{on=index($0,v)>0;next} on' CHANGELOG.md > release-notes.md
[ -s release-notes.md ] || { echo "CHANGELOG.md has no section for $version" >&2; exit 1; }
