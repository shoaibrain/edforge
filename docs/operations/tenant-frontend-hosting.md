# Tenant frontend hosting on AWS (#1945, decides #1864)

Status: design, 2026-12-17. Owner decision of 2026-12-16: leave Vercel and host
the tenant frontend on AWS, near $0 at pilot size, with no new paid service.

## Decision

**S3 + CloudFront, built with CDK in a new `tenant-web-stack`, on CloudFront's
pay-as-you-go pricing (inside its always-free allowance).** Amplify Hosting
and the CloudFront flat-rate plans were considered and not picked; reasons
below.

## What the site needs (from the frontend's `vercel.json` today)

| Need | Today on Vercel | On AWS |
|---|---|---|
| One Rsbuild SPA, deep links | `{ "src": "/(.*)", "dest": "/index.html" }` after the filesystem | CloudFront Function on viewer request: a path with no file extension becomes `index.html`. A route that contains a dot (an id such as `12.5`) would be treated as a file and answer 403 from S3, so the frontend must have no such routes (to confirm before cutover); a missing file with an extension also answers 403, not a 404 page |
| Hashed assets cached for a year | `/static/*` `max-age=31536000, immutable` | Set as object metadata on upload; managed `CachingOptimized` policy |
| `index.html`, `sw.js` never stale | `sw.js` `no-cache`; `Service-Worker-Allowed: /` | Object metadata `no-cache`; each release has its own path (below), so no invalidation is needed. `Service-Worker-Allowed` is dropped: S3 cannot return it as object metadata (only `Cache-Control` and the `Content-*` headers and `Expires`), and a worker served from the site root does not need it. If a worker is ever served from a sub-path, give `sw.js` its own behaviour with a response headers policy |
| Security headers (CSP, frame, nosniff, referrer, permissions) | Route headers | One CloudFront response headers policy with the same values |
| Same-origin API at `/api/*` | Rewrite to `${API_BASE_URL}` | Second origin: the tenant API Gateway; the viewer function strips `/api`; caching off; all viewer headers but Host forwarded |
| Same-origin avatars `/avatar/v1/<style>/<hash>.svg` (#1117) | Vercel function `api/avatar.mjs` (DiceBear) | Third origin: a small Lambda function URL behind CloudFront origin access control; responses cached for a year at the edge |
| Previews per PR | Vercel previews | Host-based: `pr-<n>.<preview domain>` serves `previews/pr-<n>/` from the same bucket; previews call the production API like the Vercel previews do today. Previews run unreviewed PR code against the production API and user pool on a public hostname, so before they are turned on they must be limited: an unlisted preview domain with a `noindex` header, plus either a login gate in the viewer function or a rule that previews sign in to the internal test tenant only. The stack's preview switch stays off until one of these is chosen |
| One-step rollback | Promote an older deployment | Releases are kept under `releases/<sha>/`; the active sha is one value in a CloudFront KeyValueStore; rollback = set the value back (a KeyValueStore change takes seconds to about a minute to reach every edge, so both releases stay in the bucket for that time) |
| Custom domain + certificate | Vercel | ACM certificate in us-east-1 (CloudFront requires it there), passed to the stack; DNS moves last, with the Vercel record kept for rollback |

## How a request is served

1. The viewer-request CloudFront Function reads the active release from the
   KeyValueStore (or the preview number from the Host header) and rewrites the
   path to `releases/<sha>/<path>` (or `previews/pr-<n>/<path>`); a path with
   no extension maps to that release's `index.html`. `/api/*` and `/avatar/*`
   pass through to their own behaviours.
2. Because the rewrite happens before the cache lookup, a new release is a new
   set of cache keys: no invalidation, and no window where an old `index.html`
   points at deleted chunks.
3. Real missing files stay an error (S3 answers 403 for a missing key behind origin access control). The older construct used for AdminWeb turns
   every 403/404 into `index.html`; the tenant site does not copy that, so a
   broken asset link is visible and `/api` errors keep their status.

## Deploy, preview and rollback

- **Deploy:** build once (`scripts/build-deploy.sh`, unchanged), `aws s3 sync
  output/ s3://<bucket>/releases/<sha>/` with the cache metadata above, then
  set `active=<sha>` in the KeyValueStore. The frontend project owns the script.
  The runner needs `s3:PutObject` on the bucket and
  `cloudfront-keyvaluestore:PutKey` on the store. That is an IAM change in the
  runner stack, so it is a Tier 2 dependency and needs the owner's approval
  before the first deploy; it is not covered by the usual one-tap deploy approval.
- **Preview:** same sync to `previews/pr-<n>/`; a bucket lifecycle rule
  expires `previews/` after 14 days.
- **Rollback:** set `active` to the previous sha (seconds to about a minute for
  the change to reach every edge, no rebuild). The
  deploy script keeps the last 10 releases.

## Price comparison (as of 2026-12-17)

`aws.amazon.com` pricing pages could not be opened from this environment, so
the numbers below are from AWS documentation and announcements found by search
on 2026-12-17. Re-check the two pricing pages before cutover.

| | S3 + CloudFront, pay as you go | CloudFront flat-rate Free | CloudFront flat-rate Pro | Amplify Hosting |
|---|---|---|---|---|
| Monthly price | $0 inside the allowance | $0 | $15 | $0 inside the free tier |
| Data out | 1 TB/month always free | 100 GB | 50 TB | 15 GB free, then $0.15/GB |
| Requests | 10M/month always free | 1M | 10M | n/a for static; SSR 500k free |
| Edge functions | 2M CloudFront Function calls, 2M KeyValueStore reads free | included | included | rewrites built in |
| Over the allowance | per GB / per request | no overage; may be throttled | no overage | per GB, build minutes after 1,000 |
| Time limit on free | none ("always free") | none | n/a | free tier limited to the first 6 to 12 months (sources differ) |
| Bundled WAF | no (not needed now) | yes | yes | add-on $15/month per app |

At pilot size (a few schools; every API call also passes through `/api`):
roughly 1 to 3M requests and well under 100 GB a month. Data and requests stay
inside the pay-as-you-go always-free allowance (1 TB, 10M requests). Function
invocations are about equal to total requests (the viewer function runs on
every site request and the strip function on every `/api` call), so 2M free
invocations can be passed. The overage is $0.10 per million, which is cents a
month, so it does not change the decision, but "all inside the allowance" is not
guaranteed. The flat-rate Free plan's 1M requests is
the tighter limit because API calls count, so it is not the default. Pro
($15/month) becomes worth it only if we later want WAF and DDoS protection
bundled. Amplify's free tier ends after the first months and its data rate is
the highest, and preview convenience is not worth that.

Lambda for avatars and S3 storage stay inside their free tiers at this size
(avatars are cached at the edge for a year, so the function runs once per
person and style). API Gateway is billed as today.

Sources: [CloudFront flat-rate plans (AWS docs)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/flat-rate-pricing-plan.html),
[AWS flat-rate plans list](https://docs.aws.amazon.com/PricingPlanManager/latest/UserGuide/plans.html),
[Flat-rate plans: new features (AWS blog)](https://aws.amazon.com/blogs/networking-and-content-delivery/amazon-cloudfront-flat-rate-pricing-plans-new-features-and-expanded-capabilities),
[Free tier data transfer expansion (AWS blog)](https://aws.amazon.com/blogs/aws/aws-free-tier-data-transfer-expansion-100-gb-from-regions-and-1-tb-from-amazon-cloudfront-per-month/),
[Amplify pricing](https://aws.amazon.com/amplify/pricing/).

## Build plan

1. **Backend PR (this lane):** `tenant-web-stack` behind
   `CDK_PARAM_TENANT_WEB_ENABLED` (off: the app does not create the stack).
   Bucket (private, encrypted, versioned off, lifecycle on `previews/`),
   origin access control, KeyValueStore, viewer function, response headers
   policy, `/api/*` and `/avatar/*` behaviours, avatar function, optional
   domain and certificate inputs. No alarm (the alarm budget is full).
   Tier 2, owner merge; deploy only on the owner's yes.
2. **Frontend project:** a deploy script (sync + KeyValueStore update), CI to
   publish previews, the avatar handler's tests carried over.
3. **Cutover:** deploy the stack, publish one release, run smoke and the
   persona run on the CloudFront domain, then move DNS. Keep Vercel one clean
   week, then remove it (#1945).

## Not decided here

- The preview domain name and whether previews use a wildcard certificate;
  until then previews can be checked on the CloudFront domain with a header.
- WAF: off. Revisit with the Pro plan if abuse shows up.

## Stack switches (built in `server/lib/tenant-web`)

The stack is created only when `CDK_PARAM_TENANT_WEB_ENABLED=true`. It then needs
`CDK_PARAM_TENANT_WEB_API_DOMAIN` and `CDK_PARAM_TENANT_WEB_API_STAGE` (plain
values, so there is no cross-stack import or export). Optional:
`CDK_PARAM_TENANT_WEB_DOMAINS` with `CDK_PARAM_TENANT_WEB_CERTIFICATE_ARN` (both or
neither), `CDK_PARAM_TENANT_WEB_PREVIEW_SUFFIX` (turns previews on),
`CDK_PARAM_TENANT_WEB_AVATAR_DIR` (a directory with `index.mjs` exporting
`handler` for a function URL event; unset means `/avatar/*` is not served and
the frontend project builds that directory from its DiceBear handler).
