# API application logs

UK, PH and KR use a 14-day maximum for redacted combined and error application logs. Each file rotates daily in UTC or at 10 MB. `LOG_RETENTION_DAYS` can shorten this interval to 1–14 days. The stdout collector must use the same maximum. Existing unrotated server logs require a separate authorized operations cleanup. These settings apply to application logs only.

For a published privacy notice, set `PRIVACY_NOTICE_VERSION_<UK|PH|KR>_<CLIENT|LAWYER>` to the exact version displayed on that site. Leave it unset for drafts or preparation pages. Existing accounts see the site's notice once when a new version is published.

Document uploads must be presigned with fileSize and confirmed by the same user and destination within one hour. Apply the database migration before the API rollout and ask clients with in-flight uploads to presign again. Check for duplicate non-null File.s3Key values before migrating; inspect shared ownership before reconciling those legacy records. Creating the unique index deliberately fails if duplicates remain.

The daily 03:15 UTC sweep clears expired upload grants. S3 object deletion requires `PURGE_FLAGGED_S3_FILES=true` after Ops verifies the bucket lifecycle and versioning configuration. With versioning enabled, a DELETE can leave older versions and requires a noncurrent-version expiration rule. Leave the worker off if a verified existing lifecycle already performs the same deletion. Review all environments before describing deletion as permanent.
