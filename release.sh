#!/bin/sh
# Builds a release from src/. The id comes from the contents, so the same code gives the same folder.
set -e
cd "$(dirname "$0")"
id=$(cat src/index.html src/sw.js src/*.css src/app.js src/engine.js src/face.js src/mesh.js src/save.js | shasum | cut -c1-10)
mkdir -p "releases/$id"
cp src/app.js src/engine.js src/face.js src/mesh.js src/save.js src/style.css "releases/$id/"
for file in index.html sw.js; do sed "s/__RELEASE__/$id/g" "src/$file" > "$file"; done
echo "$id"
