# API application logs

UK, PH and KR use a 14-day maximum for redacted combined and error application logs. Each file rotates daily in UTC or at 10 MB. `LOG_RETENTION_DAYS` can shorten this interval to 1–14 days. The stdout collector must use the same maximum. Existing unrotated server logs require a separate authorized operations cleanup. These settings apply to application logs only.

For a published privacy notice, set `PRIVACY_NOTICE_VERSION_<UK|PH|KR>_<CLIENT|LAWYER>` to the exact version displayed on that site. Leave it unset for drafts or preparation pages. Existing accounts see the site's notice once when a new version is published.

Deploy the version-aware API and both frontends before activating a revision. Set the corresponding GitHub Actions variable for each published audience and redeploy the API. Development uses the `DEV_` prefix. The dedicated UK deployment reads only the UK variables. Older clients that omit the displayed revision receive a conflict and must refresh or update before dismissing the banner.

Document uploads must be presigned with fileSize and confirmed by the same user and destination within one hour. Apply the database migration before the API rollout and ask clients with in-flight uploads to presign again. Check for duplicate non-null File.s3Key values before migrating; inspect shared ownership before reconciling those legacy records. Creating the unique index deliberately fails if duplicates remain.

The daily 03:15 UTC sweep clears expired upload grants. S3 object deletion requires `PURGE_FLAGGED_S3_FILES=true` after Ops verifies the bucket lifecycle and versioning configuration. With versioning enabled, a DELETE can leave older versions and requires a noncurrent-version expiration rule. Leave the worker off if a verified existing lifecycle already performs the same deletion. Review all environments before describing deletion as permanent.

## Client case deletion

Deploy the ChatWonder case-session erasure endpoint (#195) to every runtime serving the environment before rolling out this API. Set `CASE_SESSION_ERASURE_TARGETS` to the comma-separated HTTPS origins of all session-owning workers. Local tests may use HTTP loopback. Each address must resolve to a single known process; a shared load balancer or a multi-worker port cannot attest to erasure on every worker. Keep membership in sync when scaling or replacing instances. The Dev workflow reads `CASE_SESSION_ERASURE_TARGETS` from the GitHub `staging` environment. The UK workflow reads `UK_CASE_SESSION_ERASURE_TARGETS`, and the shared production workflow reads `CASE_SESSION_ERASURE_TARGETS` from its own environment.

Every tenant holds a deleted client case for 30 days before it is purged, and the client can restore it or end the hold with "Delete now". KR no longer erases on request: from #902 it follows the same hold as UK and PH, which is what its Terms describe. Erasure therefore runs from the daily purge, or at once for "Delete now", on all three.

Exercise a synthetic case on every runtime in staging. Check that an unavailable worker keeps the case pending and leaves its files intact, then verify a retry after recovery. The API requires a 204 response from every configured worker before removing local case data. S3 version and backup expiry follow the separate storage policy.

## Philippine accounting records

For covered Philippine accounting records, Section 235 of the National Internal Revenue Code, as amended by RA 11976 section 33, sets a five-year minimum. For the taxable year of the last entry in the books, count from the day after the return filing deadline when filed on time, or from the actual filing date when filed late. Under BIR Revenue Regulations 7-2024 section 4(A), keep material records for a pending tax protest or tax credit/refund claim through final resolution if it extends beyond the minimum.

The account purge retains anonymized accounting data. Its `retainedAt` field records the account closure event. The archive has no verified taxpayer coverage, tax year of last entry, return filing dates or tax hold status. The daily financial archive job therefore keeps all PH rows, including older rows, even when a deployment has a legacy `FINANCIAL_RETENTION_YEARS_PH` setting. Finance must establish which taxpayer, records and periods are covered, including the treatment of historical records, and supply filing and hold information before PH expiry can be implemented.
