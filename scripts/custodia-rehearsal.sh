#!/usr/bin/env bash
# Rehearses selling Custodia, from an empty database to a licence working in a real Custodia server.
# Usage: scripts/custodia-rehearsal.sh <Custodia checkout or git URL> [branch, default dev]
# Needs .NET 10 and Docker (or CUSTODIA_TEST_CONNECTION for a running PostgreSQL).
# Works in a temporary copy: your Custodia checkout is only read, and nothing is pushed or charged.
set -euo pipefail
source_repo="${1:?Usage: scripts/custodia-rehearsal.sh <Custodia checkout or git URL> [branch]}"
branch="${2:-dev}"
cd "$(dirname "$0")/.."
here="$PWD"
work="$(mktemp -d "${TMPDIR:-/tmp}/custodia-rehearsal.XXXXXX")"
export CUSTODIA_REHEARSAL_DIR="$work/licences"

echo "1/3 Buying every edition from an empty database (test key, test prices, no real Stripe)"
npx vitest run --project integration tests/integration/custodia-rehearsal.test.ts

echo "2/3 Building a copy of Custodia ($branch) that trusts the new key, in $work/custodia"
git clone --quiet --branch "$branch" "$source_repo" "$work/custodia"
cd "$work/custodia"
python3 - "$CUSTODIA_REHEARSAL_DIR/TrustedKeys.line.txt" <<'PY'
import sys
def change(path, old, new):
    text = open(path, encoding='utf-8-sig').read()
    if text.count(old) != 1: sys.exit(f'Custodia has changed: expected exactly one {old!r} in {path}')
    open(path, 'w', encoding='utf-8').write(text.replace(old, new))
line = open(sys.argv[1]).read().strip()
change('src/Custodia.Infrastructure/Licensing/Licence.cs', '#if CUSTODIA_DEMO\n        DemoKey.Value,', f'        {line}\n#if CUSTODIA_DEMO\n        DemoKey.Value,')
fixture = 'tests/Custodia.ApiTests/ApiFixture.cs'
# Remove the test key, so the server uses TrustedKeys.All exactly as a release does.
change(fixture, '            b.ConfigureTestServices(s => s.AddSingleton(new LicenceVerifier([TestLicences.Key])));\n', '')
change(fixture, '    public void RemoveLicence()', '    public void InstallFile(byte[] file) => File.WriteAllBytes(_licencePath, file);\n    public void RemoveLicence()')
PY
cp "$here/scripts/custodia-rehearsal.cs.txt" tests/Custodia.ApiTests/LicenceRehearsal.cs
dotnet build tests/Custodia.ApiTests -v quiet --nologo

echo "3/3 Installing each licence and filling every seat"
dotnet tests/Custodia.ApiTests/bin/Debug/net10.0/Custodia.ApiTests.dll -class Custodia.ApiTests.LicenceRehearsal
echo "Passed. Files are in $work"
