# Local KR scoped consultation consent

From the API repository root, install dependencies (`npm ci`), generate the Prisma client (`npx prisma generate`), then run these PowerShell commands.

```powershell
docker compose -f scripts/fixtures/kr-scoped-consent/compose.yaml up -d --wait
$env:DATABASE_URL='postgresql://postgres:fixture1111@127.0.0.1:15491/kr1111'
npx prisma migrate deploy
node scripts/fixtures/kr-scoped-consent/serve.cjs
```

The synthetic API listens on `127.0.0.1:48811`. PostgreSQL, Redis and versioned MinIO have dedicated loopback ports. The API enables issuance only in this fixture process. `--off` starts the compatible API with issuance disabled. Signing and encryption keys live in ignored `reports/kr1111/keys.json`. Preserve the keys across restarts of the same disposable database.

In another terminal, `node scripts/fixtures/kr-scoped-consent/reserve.cjs <unique-lane>` creates a new pair of client/lawyer identities, a private case and two versioned files. It signs in through native client login and the lawyer's browser-cookie refresh, verifies the workspace and selected scope, and checks for zero requests. See the resulting `reports/kr1111/<unique-lane>/manifest.json` for IDs and byte hashes. The two adjacent `private-*` files contain synthetic credentials and stay local. Use a new lane name to reset independently. Retain earlier lanes while anyone uses them.

Use `http://kr-client.ilovelawyer.localhost:48753` and `http://kr.localhost:48754` in separate browser profiles with their API origin set to `http://127.0.0.1:48811`. For Android use `adb -s <device> reverse tcp:48811 tcp:48811` followed by the paired integration test and the generated private `--dart-define-from-file`.

`node scripts/fixtures/kr-scoped-consent/probe.cjs` exercises signed HTTP handlers against the disposable database and real versioned storage. It creates its own case and key on each invocation. The copy hook overwrites latest between approval and the versioned copy. The SMTP endpoint is closed locally.

After every consumer releases its lane, stop the fixture API, run `docker compose -f scripts/fixtures/kr-scoped-consent/compose.yaml down -v` and remove this fixture's ignored `reports/kr1111` directory. A new run against an empty database requires fresh manifests and keys.
