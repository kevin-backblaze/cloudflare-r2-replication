# B2 cross-region copy worker

This Cloudflare Worker receives Backblaze B2 Event Notifications for new uploads in a source bucket and copies the uploaded object into a destination B2 bucket in another region.

## What this package does

- Accepts B2 webhook events over HTTP
- Verifies the `x-bz-event-notification-signature` HMAC signature
- Reacts to:
  - `b2:ObjectCreated:Upload`
  - `b2:ObjectCreated:MultipartUpload`
- Skips replica events by default to avoid loops
- Streams the source object from B2 into the destination bucket
- Supports optional source-path filtering and destination path rewriting

## Project files

- `src/index.ts` — Worker entry point
- `wrangler.toml` — Worker config
- `.dev.vars.example` — local secret example
- `package.json` — dependencies and scripts

## Before you start

1. Create a source B2 bucket in the source region.
2. Create a destination B2 bucket in the destination region.
3. Create application keys with read access to the source bucket and write access to the destination bucket.
4. Ask Backblaze Support to enable Event Notifications if they are not already enabled.
5. Create a B2 Event Notification rule on the source bucket pointing to your Worker URL.

## Configure the worker

Update `wrangler.toml`:

```toml
[vars]
SRC_REGION = "us-east-005"
SRC_BUCKET = "your-source-bucket"
DST_REGION = "us-west-004"
DST_BUCKET = "your-destination-bucket"
COPY_PREFIX = ""
DEST_PREFIX = ""
SKIP_REPLICA_EVENTS = "true"
```

Set secrets:

```bash
wrangler secret put B2_WEBHOOK_SECRET
wrangler secret put SRC_ACCESS_KEY_ID
wrangler secret put SRC_SECRET_ACCESS_KEY
wrangler secret put DST_ACCESS_KEY_ID
wrangler secret put DST_SECRET_ACCESS_KEY
```

For local development, copy `.dev.vars.example` to `.dev.vars` and fill in real values.

## Install and deploy

```bash
npm install
npm run deploy
```

After deployment, Cloudflare will give you a URL such as:

```text
https://b2-cross-region-copy.<subdomain>.workers.dev
```

Use that URL as the webhook target in your B2 Event Notification rule.

## Health check

```text
GET /health
```

Returns a small JSON response confirming the Worker is alive.

## Example event rule

Use these event types on the source bucket:

- `b2:ObjectCreated:Upload`
- `b2:ObjectCreated:MultipartUpload`

Set the signing secret to the same value you store in `B2_WEBHOOK_SECRET`.

## Path filtering and rewriting

You can limit the copy to only one subtree and rewrite the destination path:

```toml
COPY_PREFIX = "incoming/"
DEST_PREFIX = "replicated/"
```

Examples:

- `incoming/a.txt` -> `replicated/a.txt`
- `incoming/images/cat.jpg` -> `replicated/images/cat.jpg`

If `COPY_PREFIX` is empty, all uploaded objects are copied.
If `DEST_PREFIX` is empty, the original key is preserved.

## Recommended Cloudflare setup

For a quick start:

- deploy to `workers.dev`
- use the generated URL as the webhook target

For production:

- attach a custom domain to the Worker
- use that stable URL in the B2 notification rule
- keep `workers.dev` disabled if you do not need it

## Notes and limitations

- This Worker performs a GET from the source bucket and a PUT to the destination bucket.
- It is best for straightforward server-side replication logic.
- It does not currently preserve every possible object metadata field.
- It copies based on upload events; existing historical files are not backfilled automatically.
- To backfill existing files, use a one-time batch copy job with `rclone`, the B2 S3 API, or Backblaze Cloud Replication.

## R2 note

This package is a normal Worker source bundle, not an R2 object that Cloudflare deploys directly from R2.

Typical flow:

1. Download and unzip this package.
2. Run `npm install`.
3. Run `wrangler deploy`.

If you want to store the zip in R2 for your own distribution, that is fine, but deployment still happens through Wrangler or the Cloudflare dashboard.
