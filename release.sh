#!/usr/bin/env bash
# Zip dist/ for the Chrome Web Store as "HTTP Graph Collector_<version>.zip", with the
# localhost entries dropped from externally_connectable: they let any local dev server
# connect and receive the live traffic stream. An unpacked dist/ keeps them for local
# viewer development.
set -euo pipefail
cd "$(dirname "$0")"
v=$(node -p 'require("./dist/manifest.json").version')
out="$PWD/HTTP Graph Collector_$v.zip"
if [ -e "$out" ]; then echo "release: $out exists; bump the version first" >&2; exit 1; fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp -R dist "$tmp/dist"
node - "$tmp/dist/manifest.json" <<'JS'
const fs = require("fs");
const f = process.argv[2];
const m = JSON.parse(fs.readFileSync(f, "utf8"));
const local = /^https?:\/\/(localhost|127\.0\.0\.1)[:/]/;
const ec = m.externally_connectable;
ec.matches = ec.matches.filter((u) => !local.test(u));
if (!ec.matches.length || ec.matches.some((u) => /localhost|127\.0\.0\.1/.test(u)))
  throw new Error("externally_connectable.matches after the strip: " + JSON.stringify(ec.matches));
fs.writeFileSync(f, JSON.stringify(m, null, 4) + "\n");
JS
(cd "$tmp" && zip -qrX "$out" dist -x '*.DS_Store')
echo "$out"
unzip -p "$out" dist/manifest.json | grep -A4 '"externally_connectable"'
