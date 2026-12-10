#!/usr/bin/env bash
# Bucket CORS as code for the document upload buckets (issue #845).
#
# The browser PUTs each part of a large (multipart) upload straight to S3 and reads the part's ETag
# response header. A cross-origin response header is only readable when the bucket's CORS rule
# lists it in ExposeHeaders, so every rule that can match an upload PUT must expose ETag. (S3 uses
# the FIRST rule whose origin and method match, so ETag on a later rule alone is not enough.)
# Without it the API still completes the upload from S3 ListParts, but the bucket should expose it.
#
# READ-ONLY BY DEFAULT. It prints the bucket's current CORS (get-bucket-cors), the CORS it would
# write, and the put-bucket-cors command. It writes only with --apply AND --confirm-bucket <same
# bucket name>, then reads the CORS back.
#
# Modes:
#   merge (default)   keep every existing rule as it is (origins, methods, headers, max age) and add
#                     "ETag" to each rule's ExposeHeaders. Fails if the bucket has no CORS at all:
#                     use --origins then.
#   --origins a,b,..  write one fresh rule: those origins, GET/PUT/POST/HEAD, AllowedHeaders *,
#                     ExposeHeaders ETag, MaxAgeSeconds 3000 (the LocalStack rule, origins narrowed).
#   --no-expose-etag  the opposite of merge: remove ETag from every rule. LocalStack only (needs
#                     --endpoint-url), to reproduce issue #845 locally.
#
# Options: --bucket <name> (required)  --region <region>  --endpoint-url <url>  --profile <name>
#          --apply  --confirm-bucket <name>
#
# Needs the AWS CLI v2 and jq.
#
# Examples:
#   # dry run against a real bucket (reads only):
#   scripts/s3/apply-bucket-cors.sh --bucket ilovelawyer-uk --region eu-west-2
#   # write it (an admin, after reviewing the dry run):
#   scripts/s3/apply-bucket-cors.sh --bucket ilovelawyer-uk --region eu-west-2 --apply --confirm-bucket ilovelawyer-uk
#   # LocalStack: make the local bucket behave like a bucket WITHOUT ExposeHeaders ETag, and back:
#   scripts/s3/apply-bucket-cors.sh --bucket ilovelawyer-local --endpoint-url http://localhost:4566 --no-expose-etag --apply --confirm-bucket ilovelawyer-local
#   scripts/s3/apply-bucket-cors.sh --bucket ilovelawyer-local --endpoint-url http://localhost:4566 --apply --confirm-bucket ilovelawyer-local
set -euo pipefail

BUCKET="" REGION="" ENDPOINT="" PROFILE="" ORIGINS="" APPLY=0 CONFIRM="" STRIP=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --bucket) BUCKET="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --endpoint-url) ENDPOINT="$2"; shift 2 ;;
    --profile) PROFILE="$2"; shift 2 ;;
    --origins) ORIGINS="$2"; shift 2 ;;
    --no-expose-etag) STRIP=1; shift ;;
    --apply) APPLY=1; shift ;;
    --confirm-bucket) CONFIRM="$2"; shift 2 ;;
    -h|--help) awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

[[ -n "$BUCKET" ]] || { echo "--bucket is required" >&2; exit 2; }
command -v aws >/dev/null || { echo "The AWS CLI is required" >&2; exit 2; }
command -v jq >/dev/null || { echo "jq is required" >&2; exit 2; }
if [[ "$STRIP" == 1 ]] && ! [[ "$ENDPOINT" =~ ^https?://(localhost|127\.0\.0\.1|localstack|host\.docker\.internal)(:[0-9]+)?(/|$) ]]; then
  echo "--no-expose-etag breaks large uploads' ETag reads; it is for LocalStack only (--endpoint-url http://localhost:4566)." >&2
  exit 2
fi
if [[ "$STRIP" == 1 && -n "$ORIGINS" ]]; then
  echo "--no-expose-etag and --origins don't go together" >&2
  exit 2
fi

AWS=(aws s3api)
[[ -n "$REGION" ]] && AWS+=(--region "$REGION")
[[ -n "$ENDPOINT" ]] && AWS+=(--endpoint-url "$ENDPOINT")
[[ -n "$PROFILE" ]] && AWS+=(--profile "$PROFILE")

echo "== Current CORS of s3://$BUCKET (get-bucket-cors, read-only)"
set +e
CURRENT=$("${AWS[@]}" get-bucket-cors --bucket "$BUCKET" --output json 2>&1)
STATUS=$?
set -e
if [[ $STATUS -ne 0 ]]; then
  if grep -q "NoSuchCORSConfiguration" <<<"$CURRENT"; then
    CURRENT='{"CORSRules":[]}'
    echo "(none: the bucket has no CORS configuration)"
  else
    echo "$CURRENT" >&2
    exit 1
  fi
else
  echo "$CURRENT"
fi

if [[ -n "$ORIGINS" ]]; then
  NEW=$(jq -n --arg origins "$ORIGINS" '{CORSRules: [{
    AllowedOrigins: ($origins | split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0))),
    AllowedMethods: ["GET", "PUT", "POST", "HEAD"],
    AllowedHeaders: ["*"],
    ExposeHeaders: ["ETag"],
    MaxAgeSeconds: 3000
  }]}')
elif [[ "$STRIP" == 1 ]]; then
  if [[ $(jq '.CORSRules | length' <<<"$CURRENT") == 0 ]]; then
    echo "The bucket has no CORS rules, so there is no ETag to remove." >&2
    exit 1
  fi
  NEW=$(jq '{CORSRules: [.CORSRules[] | .ExposeHeaders = ((.ExposeHeaders // []) | map(select(ascii_downcase != "etag"))) | if (.ExposeHeaders | length) == 0 then del(.ExposeHeaders) else . end]}' <<<"$CURRENT")
else
  if [[ $(jq '.CORSRules | length' <<<"$CURRENT") == 0 ]]; then
    echo "The bucket has no CORS rules to merge into. Re-run with --origins <comma-separated origins>." >&2
    exit 1
  fi
  # Every rule gets ETag (kept once, whatever its case), nothing else changes.
  NEW=$(jq '{CORSRules: [.CORSRules[] | .ExposeHeaders = (((.ExposeHeaders // []) | map(select(ascii_downcase != "etag"))) + ["ETag"])]}' <<<"$CURRENT")
fi

echo
echo "== CORS to write"
echo "$NEW"

echo
echo "== Command"
echo "${AWS[*]} put-bucket-cors --bucket $BUCKET --cors-configuration '$(jq -c . <<<"$NEW")'"

if [[ "$APPLY" != 1 ]]; then
  echo
  echo "Dry run: nothing was written. Add --apply --confirm-bucket $BUCKET to write it."
  exit 0
fi
if [[ "$CONFIRM" != "$BUCKET" ]]; then
  echo "--apply needs --confirm-bucket $BUCKET (the same bucket name) to write." >&2
  exit 2
fi

# Inline, not file://: a Windows aws.exe run from Git Bash can't open a /tmp path.
"${AWS[@]}" put-bucket-cors --bucket "$BUCKET" --cors-configuration "$(jq -c . <<<"$NEW")"
echo
echo "== CORS after (get-bucket-cors)"
"${AWS[@]}" get-bucket-cors --bucket "$BUCKET" --output json
