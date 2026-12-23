#!/usr/bin/env bash
# Runs the Playwright suite in the official Playwright image (browsers and system libraries included),
# against DynamoDB Local. Docker here is rootless, so the container's root maps to the invoking user.
# Used locally; CI installs browsers on the runner instead. Extra args go to
# `playwright test`, e.g. `scripts/e2e-docker.sh --project=chromium`.
set -euo pipefail
cd "$(dirname "$0")/.."
WEB="$(pwd)"
REPO="$(cd .. && pwd)"
# Tag matches web's @playwright/test exactly (checked by scripts/test/lockstep.test.ts). The digest is the
# image index digest of that tag: the Docker-Content-Digest header of a HEAD request to
# https://mcr.microsoft.com/v2/playwright/manifests/<tag> with an OCI image index Accept header.
PW_IMAGE="mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe"
DDB_IMAGE="amazon/dynamodb-local@sha256:6ada631ec7aa5fc83446855eb17233e3dad184fec47477e8140c6c569cfe0c86"
DDB_PORT="${DDB_PORT:-8011}"

pnpm build >/dev/null
ddb=$(docker run -d --rm -p "127.0.0.1:${DDB_PORT}:8000" "$DDB_IMAGE" -jar DynamoDBLocal.jar -inMemory)
trap 'docker rm -f "$ddb" >/dev/null' EXIT
for _ in $(seq 1 60); do curl -s -o /dev/null "http://127.0.0.1:${DDB_PORT}" && break; sleep 0.5; done

docker run --rm --network host --ipc=host \
  -e HOME=/tmp -e CI=1 \
  -e DYNAMODB_ENDPOINT="http://127.0.0.1:${DDB_PORT}" \
  -v "$REPO:$REPO" -w "$WEB" \
  "$PW_IMAGE" node node_modules/@playwright/test/cli.js test "$@"
