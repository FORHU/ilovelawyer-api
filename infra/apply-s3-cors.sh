#!/usr/bin/env bash
# Applies infra/s3-cors.json to the bucket the API signs uploads for.
#
# Why this file exists: the bucket's CORS list is hand-maintained in the console
# and is not derivable from the code, so a new site hostname gets missed. Issue
# #863: kr.ilovelawyer.com and all three *-client production hosts were absent,
# which broke every document upload on those sites.
#
# Browsers PUT file bytes straight to a presigned S3 URL (see src/utils/s3.ts,
# getPresignedUploadUrl / getPresignedPartUrl), so every origin that can reach an
# upload form must be in AllowedOrigins. Downloads do NOT: they go through the
# same-origin /files/<jwt> proxy (getProxyFileUrl), which is why GET and HEAD are
# deliberately absent from AllowedMethods.
#
# ExposeHeaders must include ETag. Files over MULTIPART_THRESHOLD_BYTES (100 MB)
# go up as a multipart upload and the browser has to read each part's ETag off
# the PUT response to send back to /multipart/complete, which requires it
# (lawyerCompleteMultipartSchema: etag is required). Without ExposeHeaders the
# browser cannot read that header and every large upload fails, on every origin.
#
#   usage: BUCKET=ilovelawyer-dev REGION=ap-southeast-1 ./infra/apply-s3-cors.sh
set -Eeuo pipefail

# Git Bash hands Windows programs a /c/... path that they resolve as C:\c\...,
# so node and aws.exe both fail on an absolute path built here. Work from this
# directory and use relative paths only.
cd "$(dirname "$0")"

BUCKET=${BUCKET:?set BUCKET}
REGION=${REGION:-ap-southeast-1}

echo "saving the current config for rollback..."
if aws s3api get-bucket-cors --bucket "$BUCKET" --region "$REGION" > s3-cors.previous.json 2>/dev/null; then
  echo "  saved to infra/s3-cors.previous.json"
else
  echo '{"CORSRules":[]}' > s3-cors.previous.json
  echo "  bucket had no CORS config; saved an empty one"
fi

aws s3api put-bucket-cors --bucket "$BUCKET" --region "$REGION" \
  --cors-configuration "file://s3-cors.json"
echo "applied to $BUCKET"
echo

# Preflight every production hostname, so a missing origin fails loudly here
# rather than silently in somebody's browser.
fail=0
for origin in $(node -e 'console.log(require("./s3-cors.json").CORSRules[0].AllowedOrigins.filter(function(o){return o.indexOf("https://")===0 && /\.ilovelawyer\.com$/.test(o)}).join(" "))'); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -X OPTIONS \
    -H "Origin: $origin" -H "Access-Control-Request-Method: PUT" \
    "https://$BUCKET.s3.$REGION.amazonaws.com/documents/preflight-probe")
  printf '  %-42s %s\n' "$origin" "$code"
  [ "$code" = "200" ] || fail=1
done
[ "$fail" -eq 0 ] || { echo "FAIL: an origin was refused"; exit 1; }
echo
echo "all origins allowed"
