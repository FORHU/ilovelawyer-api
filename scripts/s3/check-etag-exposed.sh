#!/usr/bin/env bash
# Read-only check that a bucket's CORS lets a browser on <origin> read the ETag header of an upload
# PUT (issue #845). Sends what a browser sends and prints the CORS headers S3 answers with. Nothing
# is written: the PUT preflight is an OPTIONS request, and the second request is a HEAD of a key
# that doesn't exist.
#
# Usage: scripts/s3/check-etag-exposed.sh <bucket-url> <origin>
#   scripts/s3/check-etag-exposed.sh https://ilovelawyer-uk.s3.eu-west-2.amazonaws.com https://uk.ilovelawyer.com
#   scripts/s3/check-etag-exposed.sh http://localhost:4566/ilovelawyer-local http://localhost:3000
#
# Passes when S3's answer to the PUT preflight has Access-Control-Allow-Origin for the origin and
# Access-Control-Expose-Headers containing ETag. Only the preflight counts: S3 answers it from the
# first rule matching the origin and PUT, the rule upload PUTs get. The HEAD is shown for
# information, since it can match a different rule.
set -euo pipefail

BUCKET_URL="${1:?bucket URL, e.g. https://<bucket>.s3.<region>.amazonaws.com}"
ORIGIN="${2:?origin, e.g. https://uk.ilovelawyer.com}"
PROBE="${BUCKET_URL%/}/cors-etag-probe-$(date +%s)"

echo "== OPTIONS preflight for an upload PUT from $ORIGIN"
PREFLIGHT=$(curl -s -o /dev/null -D - -X OPTIONS "$PROBE" \
  -H "Origin: $ORIGIN" \
  -H "Access-Control-Request-Method: PUT" \
  -H "Access-Control-Request-Headers: content-type" | tr -d '\r') || true
[[ -n "$PREFLIGHT" ]] || { echo "FAIL: no answer from $PROBE (check the bucket URL)."; exit 1; }
grep -i '^HTTP/\|^access-control-' <<<"$PREFLIGHT" || true

echo
echo "== HEAD with Origin (information only: it can match a different rule than PUT)"
ACTUAL=$(curl -s -o /dev/null -D - -I "$PROBE" -H "Origin: $ORIGIN" | tr -d '\r') || true
grep -i '^HTTP/\|^access-control-' <<<"$ACTUAL" || true

echo
if grep -qi "^access-control-allow-origin:" <<<"$PREFLIGHT" \
  && grep -i "^access-control-expose-headers:" <<<"$PREFLIGHT" | grep -qi "etag"; then
  echo "PASS: $ORIGIN may PUT and read ETag."
else
  echo "FAIL: no Access-Control-Expose-Headers with ETag for $ORIGIN (or the origin isn't allowed)."
  exit 1
fi
