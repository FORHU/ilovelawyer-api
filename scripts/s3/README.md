# Upload bucket CORS: expose ETag (issue #845)

Files over 100 MB (`MULTIPART_THRESHOLD_BYTES`) go up as an S3 multipart upload. The browser PUTs
each part to a presigned URL and reads the `ETag` response header. A browser can read that header
cross-origin only when the bucket's CORS rule lists it in `ExposeHeaders`. LocalStack's bucket has
it (`docker/localstack-init/ready-create-bucket.sh`). The UK and PH buckets apparently don't, so
uploads over 100 MB fail there.

The API now completes the upload from S3 `ListParts` when a part arrives without an ETag. This is
the default, with no switch. The buckets should still expose ETag. Then the browser sends the
ETags and the API doesn't need the extra `ListParts` call.

S3 uses the **first** CORS rule whose origin and method match a request. Every rule that can match
an upload `PUT` therefore needs `ETag`. The script adds it to every rule.

## Scripts

| Script | What it does |
| --- | --- |
| `apply-bucket-cors.sh` | Read-only by default. It prints `get-bucket-cors`, the CORS it would write, and the `put-bucket-cors` command. It writes only with `--apply --confirm-bucket <bucket>`, then reads the CORS back. In the default mode (merge), every existing rule stays as it is and `ETag` is added to each rule's `ExposeHeaders`. `--origins a,b` writes one fresh rule instead. `--no-expose-etag` is for LocalStack only. Needs AWS CLI v2 and `jq`. |
| `check-etag-exposed.sh <bucket-url> <origin>` | Read-only. It sends an `OPTIONS` preflight for a `PUT` and a `HEAD` with `Origin`, and prints `PASS` when S3 answers with `Access-Control-Expose-Headers: ETag` for that origin. |

## IAM: the API role needs ListParts

When a browser sends a part without an ETag, the API calls S3 `ListParts`, which needs the IAM
action **`s3:ListMultipartUploadParts`** on `arn:aws:s3:::BUCKET/*`. `s3:PutObject` and
`s3:GetObject` don't cover it. Aborting needs `s3:AbortMultipartUpload`. Without these the
fallback gets AccessDenied, the upload fails with 409, and the API logs "S3 refused a multipart
call". Check the role or key each stack uses: UK runs on its instance role, PH prod and dev on
static keys (see the deploy workflows). Exposing ETag in the bucket CORS (below) avoids the
ListParts call altogether.

## Per environment

The bucket and region come from the deploy workflows. The origins are the app hosts in
`src/utils/tenant-host.ts`. Each deploy's real origin list is the GitHub variables named below,
which this repo can't read. Compare them with `AllowedOrigins` from `get-bucket-cors` before you
apply anything.

| Environment | Bucket | Region | Source | Origins that upload (lawyer app + client app) |
| --- | --- | --- | --- | --- |
| UK prod | `ilovelawyer-uk` | `eu-west-2` | `.github/workflows/deploy-uk.yml` (`AWS_S3_BUCKET`, `AWS_S3_REGION`) | `https://uk.ilovelawyer.com`, `https://uk-client.ilovelawyer.com`, plus any other client-app host in vars `UK_CLIENT_URL` / `UK_USER_APP_URL` (e.g. `https://ilovelawyer.com`, `https://app.ilovelawyer.com`) |
| PH prod | **unknown**: the secret `AWS_S3_BUCKET` in `deploy-production.yml` | `ap-southeast-1` | `.github/workflows/deploy-production.yml` | `https://ph.ilovelawyer.com`, `https://ph-client.ilovelawyer.com`, plus var `CLIENT_URL` |
| KR prod | **unknown**. The repo doesn't say which stack serves `kr.ilovelawyer.com`. If it's `deploy-production.yml`, the bucket is the same one as PH. | `ap-southeast-1` if so | none | `https://kr.ilovelawyer.com`, `https://kr-client.ilovelawyer.com` |
| Staging / dev (ph-dev, uk-dev, kr-dev) | `ilovelawyer-dev` | `ap-southeast-1` | `.github/workflows/deploy-dev.yml` | `https://ph-dev.ilovelawyer.com`, `https://uk-dev.ilovelawyer.com`, `https://kr-dev.ilovelawyer.com`, `https://{uk,ph,kr}-client-dev.ilovelawyer.com`, plus vars `DEV_CLIENT_URL` / `DEV_USER_APP_URL` |
| Local | `ilovelawyer-local` (LocalStack) | `ap-southeast-1` | `docker-compose.yml` | `*` |

To find the PH/KR prod bucket name, read the secret's value in the repo settings, or run
`aws s3api list-buckets --query 'Buckets[].Name'` in the production account. Both are read-only.

## What an admin runs, per bucket

Replace `BUCKET`, `REGION` and `ORIGIN` with one row from the table above. Run steps 1 and 2
first and read their output before step 3.

```sh
# 1. Before (read-only)
aws s3api get-bucket-cors --bucket BUCKET --region REGION

# 2. Dry run: shows the merged CORS (existing rules kept, ETag added to each) and the exact command
scripts/s3/apply-bucket-cors.sh --bucket BUCKET --region REGION

# 3. Write it
scripts/s3/apply-bucket-cors.sh --bucket BUCKET --region REGION --apply --confirm-bucket BUCKET

# 4. After (read-only): every rule's ExposeHeaders contains "ETag"
aws s3api get-bucket-cors --bucket BUCKET --region REGION

# 5. Browser check (read-only), once per origin that uploads
scripts/s3/check-etag-exposed.sh https://BUCKET.s3.REGION.amazonaws.com ORIGIN
```

Without the script, the same merge is one `jq` call on `get-bucket-cors` output:

```sh
aws s3api get-bucket-cors --bucket BUCKET --region REGION \
  | jq -c '{CORSRules: [.CORSRules[] | .ExposeHeaders = (((.ExposeHeaders // []) | map(select(ascii_downcase != "etag"))) + ["ETag"])]}' \
  > cors.json
cat cors.json   # review
aws s3api put-bucket-cors --bucket BUCKET --region REGION --cors-configuration file://cors.json
```

If step 1 says `NoSuchCORSConfiguration`, the bucket has no CORS at all. That can't be the bucket
uploads use today, since the single-PUT upload under 100 MB needs CORS too. Check that you have the
right bucket and region. If it really is the right bucket, write a fresh rule:

```json
{
  "CORSRules": [{
    "AllowedOrigins": ["https://uk.ilovelawyer.com", "https://uk-client.ilovelawyer.com"],
    "AllowedMethods": ["GET", "PUT", "POST", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }]
}
```

(`scripts/s3/apply-bucket-cors.sh --bucket BUCKET --region REGION --origins "https://a,https://b"`
builds the same rule.)

## Reproducing #845 locally (LocalStack)

```sh
# Start LocalStack with a bucket whose CORS does NOT expose ETag
S3_CORS_EXPOSE_ETAG=0 docker compose up -d localstack
# or switch a LocalStack that's already running
docker exec -e S3_CORS_EXPOSE_ETAG=0 ilovelawyer-localstack sh /etc/localstack/init/ready.d/create-bucket.sh
scripts/s3/check-etag-exposed.sh http://localhost:4566/ilovelawyer-local http://localhost:3000   # FAIL

# Back to the normal bucket (ETag exposed)
docker exec -e S3_CORS_EXPOSE_ETAG=1 ilovelawyer-localstack sh /etc/localstack/init/ready.d/create-bucket.sh
scripts/s3/check-etag-exposed.sh http://localhost:4566/ilovelawyer-local http://localhost:3000   # PASS
```

## Completing an upload: 409, 503 and replays (ET06)

`POST .../uploads/multipart/complete` answers one of four ways:

| Case | Response | Upload id |
| --- | --- | --- |
| Completed | 204 | done |
| Transient S3 error (5xx, SlowDown, InternalError, throttling, timeout, network, or an error the API doesn't recognise) | **503** `MULTIPART_RETRYABLE`, `Retry-After: 2` header (exposed by the API's CORS), `retryAfter` and `retryAfterSeconds` (seconds) in the body | **kept open**: retry the same complete, don't re-upload |
| Replay after an earlier complete succeeded but its response was lost (S3 says NoSuchUpload, the object is at the key at the grant's size) | 204 | done |
| S3 no longer has the upload and there is no object at the key | **409** `MULTIPART_INCOMPLETE` | already gone: upload the file again |
| Definite failure (a part missing or the wrong size, an S3 4xx such as InvalidPart or AccessDenied) | **409** `MULTIPART_INCOMPLETE` | aborted: upload the file again |

A second complete of the same upload, sent while the first is still running in the same API
process, waits for the first and gets its answer.

The message is "Upload couldn't be finished. Please try again or contact support." On KR it is
"업로드를 완료하지 못했습니다. 다시 시도하거나 고객센터에 문의해 주세요." Only confirm creates the document: it
consumes the grant in its transaction, so a second confirm of the same key creates nothing.

### Injecting one SlowDown locally

`MULTIPART_FAIL_COMPLETE_ONCE=1` makes the **first** complete of **each** upload id fail with an
injected S3 SlowDown (503). The second complete of that upload id goes through. It is off by
default. It only works with `NODE_ENV` other than `production` and `AWS_S3_ENDPOINT` on this
machine (LocalStack), so a deployed stack can't turn it on. Every deploy runs
`NODE_ENV=production` against real S3. The API logs a warning at startup when the flag is on.

```sh
# .env: LocalStack S3 settings from .env.example, plus
MULTIPART_FAIL_COMPLETE_ONCE=1
npm run dev     # restart the API after changing .env
```
