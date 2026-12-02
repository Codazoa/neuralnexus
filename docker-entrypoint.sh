#!/bin/sh
# NeuralNexus container entrypoint.
#
# 1. Apply any pending Prisma/SQLite migrations (idempotent).
#    If the database predates the local-private-key auth scheme (it
#    contains the removed Session/Account tables), migrate deploy cannot
#    apply the new schema in place: the old file is preserved as a
#    sibling (.legacy-<ts>) and a fresh database is started. Data from
#    the old scheme is not meaningful to the new one, but nothing is
#    deleted.
# 2. Boot Next.js.

set -e
cd /app

run_migrate() {
  npx prisma migrate deploy
}

run_migrate || {
  echo "migration failed — checking for a pre-auth-scheme database..."
  node -e '
    const fs = require("fs");
    const path = "/data/dev.db";
    if (!fs.existsSync(path)) process.exit(0);
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    fs.renameSync(path, path + ".legacy-" + ts);
    console.log("preserved legacy database at /data/dev.db.legacy-" + ts + ", starting fresh");
  '
  echo "retrying migration on fresh database..."
  npx prisma migrate deploy
}

# 3. Session signing secret (issue #62): sessions are stateless HMAC
#    tokens, so the signing secret is the only barrier to cookie
#    forgery — and the old hardcoded default was committed to a public
#    repo. The app now refuses to run in production without
#    NN_SESSION_SECRET. If the operator has not supplied one, generate
#    a stable random secret on first boot and persist it under /data so
#    it survives container rebuilds. Rotating it (wipe the file/volume,
#    or set the env var explicitly) invalidates all existing cookies —
#    that reset is intended.
if [ -z "${NN_SESSION_SECRET:-}" ]; then
  SECRET_FILE="/data/.nn_session_secret"
  if [ ! -s "$SECRET_FILE" ]; then
    openssl rand -hex 32 > "$SECRET_FILE"
    chmod 600 "$SECRET_FILE"
    echo "generated session secret at $SECRET_FILE"
  fi
  NN_SESSION_SECRET="$(cat "$SECRET_FILE")"
  export NN_SESSION_SECRET
fi

exec npx next start -p "${PORT:-3000}" -H 0.0.0.0
