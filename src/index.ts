import { AwsClient } from "aws4fetch";

interface Env {
  B2_WEBHOOK_SECRET: string;

  SRC_ACCESS_KEY_ID: string;
  SRC_SECRET_ACCESS_KEY: string;
  SRC_REGION: string;
  SRC_BUCKET: string;

  DST_ACCESS_KEY_ID: string;
  DST_SECRET_ACCESS_KEY: string;
  DST_REGION: string;
  DST_BUCKET: string;

  COPY_PREFIX?: string;
  DEST_PREFIX?: string;
  SKIP_REPLICA_EVENTS?: string;
  LOG_LEVEL?: string;
}

type B2Event = {
  eventType?: string;
  bucketName?: string;
  objectName?: string;
  contentType?: string;
  contentLength?: number;
  fileInfo?: Record<string, string>;
  objectInfo?: Record<string, string>;
};

type B2Envelope = {
  events?: B2Event[];
};

const CREATED_EVENTS = new Set([
  "b2:ObjectCreated:Upload",
  "b2:ObjectCreated:MultipartUpload",
]);

const REPLICA_EVENTS = new Set([
  "b2:ObjectCreated:Replica",
  "b2:ObjectCreated:MultipartReplica",
]);

function logInfo(env: Env, message: string, extra?: unknown): void {
  if ((env.LOG_LEVEL ?? "info") === "none") return;
  console.log(message, extra ?? "");
}

function logError(message: string, extra?: unknown): void {
  console.error(message, extra ?? "");
}

function encodeHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );

  return encodeHex(signature);
}

async function verifyWebhookSignature(
  request: Request,
  rawBody: string,
  secret: string,
): Promise<boolean> {
  const header = request.headers.get("x-bz-event-notification-signature");
  if (!header) return false;

  const expected = await hmacSha256Hex(secret, rawBody);
  return header.trim().toLowerCase() === expected.toLowerCase();
}

function b2S3Endpoint(region: string): string {
  return `https://s3.${region}.backblazeb2.com`;
}

function encodeObjectKey(key: string): string {
  return key
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function normalizePrefix(prefix?: string): string {
  if (!prefix) return "";
  return prefix.replace(/^\/+/, "");
}

function shouldSkipReplicaEvents(env: Env): boolean {
  return (env.SKIP_REPLICA_EVENTS ?? "true").toLowerCase() !== "false";
}

function shouldCopyKey(key: string, copyPrefix?: string): boolean {
  const normalized = normalizePrefix(copyPrefix);
  if (!normalized) return true;
  return key.startsWith(normalized);
}

function buildDestinationKey(sourceKey: string, copyPrefix?: string, destPrefix?: string): string {
  const normalizedCopyPrefix = normalizePrefix(copyPrefix);
  const normalizedDestPrefix = normalizePrefix(destPrefix);

  const suffix = normalizedCopyPrefix && sourceKey.startsWith(normalizedCopyPrefix)
    ? sourceKey.slice(normalizedCopyPrefix.length).replace(/^\/+/, "")
    : sourceKey;

  if (!normalizedDestPrefix) return suffix;
  if (!suffix) return normalizedDestPrefix;
  return `${normalizedDestPrefix.replace(/\/$/, "")}/${suffix}`;
}

function makeAwsClient(accessKeyId: string, secretAccessKey: string): AwsClient {
  return new AwsClient({ accessKeyId, secretAccessKey });
}

async function copyObject(
  env: Env,
  sourceKey: string,
  destinationKey: string,
  hintedContentType?: string,
): Promise<void> {
  const srcClient = makeAwsClient(env.SRC_ACCESS_KEY_ID, env.SRC_SECRET_ACCESS_KEY);
  const dstClient = makeAwsClient(env.DST_ACCESS_KEY_ID, env.DST_SECRET_ACCESS_KEY);

  const sourceUrl = `${b2S3Endpoint(env.SRC_REGION)}/${env.SRC_BUCKET}/${encodeObjectKey(sourceKey)}`;
  const destinationUrl = `${b2S3Endpoint(env.DST_REGION)}/${env.DST_BUCKET}/${encodeObjectKey(destinationKey)}`;

  const getResponse = await srcClient.fetch(sourceUrl, {
    method: "GET",
    aws: { service: "s3", region: env.SRC_REGION },
  });

  if (!getResponse.ok || !getResponse.body) {
    throw new Error(`Source GET failed with ${getResponse.status}`);
  }

  const contentType = getResponse.headers.get("content-type") ?? hintedContentType ?? "application/octet-stream";
  const contentLength = getResponse.headers.get("content-length");
  const cacheControl = getResponse.headers.get("cache-control");
  const contentDisposition = getResponse.headers.get("content-disposition");
  const contentEncoding = getResponse.headers.get("content-encoding");
  const contentLanguage = getResponse.headers.get("content-language");

  const putHeaders = new Headers();
  putHeaders.set("content-type", contentType);
  if (contentLength) putHeaders.set("content-length", contentLength);
  if (cacheControl) putHeaders.set("cache-control", cacheControl);
  if (contentDisposition) putHeaders.set("content-disposition", contentDisposition);
  if (contentEncoding) putHeaders.set("content-encoding", contentEncoding);
  if (contentLanguage) putHeaders.set("content-language", contentLanguage);

  const putResponse = await dstClient.fetch(destinationUrl, {
    method: "PUT",
    headers: putHeaders,
    body: getResponse.body,
    aws: { service: "s3", region: env.DST_REGION },
  });

  if (!putResponse.ok) {
    const errorText = await putResponse.text();
    throw new Error(`Destination PUT failed with ${putResponse.status}: ${errorText}`);
  }
}

async function handleEvent(env: Env, event: B2Event): Promise<Record<string, string>> {
  const eventType = event.eventType ?? "";
  const sourceKey = event.objectName ?? "";

  if (!sourceKey) {
    return { status: "skipped", reason: "missing objectName" };
  }

  if (shouldSkipReplicaEvents(env) && REPLICA_EVENTS.has(eventType)) {
    return { status: "skipped", reason: `ignored ${eventType}` };
  }

  if (!CREATED_EVENTS.has(eventType)) {
    return { status: "skipped", reason: `ignored ${eventType || "unknown event"}` };
  }

  if (!shouldCopyKey(sourceKey, env.COPY_PREFIX)) {
    return { status: "skipped", reason: "outside configured COPY_PREFIX" };
  }

  const destinationKey = buildDestinationKey(sourceKey, env.COPY_PREFIX, env.DEST_PREFIX);
  await copyObject(env, sourceKey, destinationKey, event.contentType);

  return {
    status: "copied",
    sourceKey,
    destinationKey,
    eventType,
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "b2-cross-region-copy",
        time: new Date().toISOString(),
      });
    }

    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    const rawBody = await request.text();
    const verified = await verifyWebhookSignature(request, rawBody, env.B2_WEBHOOK_SECRET);
    if (!verified) {
      return new Response("Invalid signature", { status: 401 });
    }

    let payload: B2Envelope;
    try {
      payload = JSON.parse(rawBody) as B2Envelope;
    } catch {
      return new Response("Invalid JSON body", { status: 400 });
    }

    const results: Array<Record<string, string>> = [];

    for (const event of payload.events ?? []) {
      try {
        const result = await handleEvent(env, event);
        results.push(result);
        logInfo(env, "Processed event", result);
      } catch (error) {
        const result = {
          status: "error",
          sourceKey: event.objectName ?? "",
          eventType: event.eventType ?? "",
          reason: error instanceof Error ? error.message : String(error),
        };
        results.push(result);
        logError("Failed to process event", result);
      }
    }

    return Response.json({
      ok: true,
      received: (payload.events ?? []).length,
      results,
    });
  },
};
