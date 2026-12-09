#!/usr/bin/env bash
set -euo pipefail
echo "head=$(git rev-parse HEAD)"
node --version
pnpm --version
sha256sum -c <<'HASHES'
471270b61883b4ec862e80a5e660f6efbf97ab7fd21312e488da3fa1a46f941e  scripts/generate-validators.mjs
f8991eef3969b3fa2501ca67b90d72059ae0b8f2c3bdb4d5713c6f3f9b7da559  src/commands/stdlib/llm_invoke.validators.d.cts
287034ca66319bb2d2661f499f7e8ba4a64d206bcc33d9b03ddb04d89a7fd267  test/core_import.test.ts
85adb544a7aac5ea5bb049fc31623d2afd426e71a2903fff6ab68b473876203b  package.json
828a8fa5187ce697f5486b071f4eadff4aaa780dc2296650709b313ea424b97f  src/commands/stdlib/llm_invoke.ts
HASHES
pnpm install --frozen-lockfile
root=$PWD
scratch=$(mktemp -d /tmp/lobster-proof.XXXXXX)
export TMPDIR="$scratch" TMP="$scratch" TEMP="$scratch"
cp src/commands/stdlib/llm_invoke.ts "$scratch/candidate.ts"
trap 'cp "$scratch/candidate.ts" "$root/src/commands/stdlib/llm_invoke.ts"; rm -rf "$scratch"' EXIT
git show 8325b205aeea4fa57379a7bc5232d4a86318c3d4:src/commands/stdlib/llm_invoke.ts > src/commands/stdlib/llm_invoke.ts
pnpm exec tsc -p tsconfig.json
echo "BASELINE_DIST_BYTES=$(find dist/src -type f -printf '%s\n' | awk '{n+=$1}END{print n}')"
set +e
node --test dist/test/core_import.test.js > "$scratch/red.log" 2>&1
red=$?
set -e
test "$red" -ne 0
grep -q 'EvalError: Code generation from strings disallowed' "$scratch/red.log"
echo "RED regression on main: exit=$red EvalError"
cp "$scratch/candidate.ts" src/commands/stdlib/llm_invoke.ts
pnpm build
node bin/lobster.js doctor
pnpm lint
pnpm typecheck
pnpm exec tsc -p tsconfig.json
node --test dist/test/core_import.test.js dist/test/validation.test.js dist/test/llm_invoke.test.js dist/test/core_tool_runtime.test.js > "$scratch/focused.log" 2>&1 || { tail -100 "$scratch/focused.log"; exit 1; }
tail -10 "$scratch/focused.log"
pnpm test > "$scratch/tests.log" 2>&1 || { tail -120 "$scratch/tests.log"; exit 1; }
tail -12 "$scratch/tests.log"
cp dist/test/core_import.test.js "$scratch/regression.js"
wc -lc dist/src/commands/stdlib/llm_invoke.validators.cjs
echo "CANDIDATE_DIST_BYTES=$(find dist/src -type f -printf '%s\n' | awk '{n+=$1}END{print n}')"
npm pack --json > "$scratch/pack.json"
archive="$PWD/$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1]))[0].filename)' "$scratch/pack.json")"
cat "$scratch/pack.json" | node -e 'let s="";for await(const c of process.stdin)s+=c; const p=JSON.parse(s)[0];console.log(JSON.stringify({filename:p.filename,size:p.size,unpackedSize:p.unpackedSize,files:p.files.filter(f=>f.path.includes("validators"))}))' --input-type=module
mkdir -p "$scratch/consumer/dist/test"
cp "$scratch/regression.js" "$scratch/consumer/dist/test/core_import.test.js"
cd "$scratch/consumer"
printf '{"name":"lobster-consumer-proof","private":true,"type":"module"}\n' > package.json
npm install --ignore-scripts --no-audit --no-fund "$archive"
node --test dist/test/core_import.test.js
echo "GREEN packed package: ordinary and no-string-code-generation validation passed"
cd -
rm "$archive"
