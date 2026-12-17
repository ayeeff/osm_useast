import { DurableObject } from "cloudflare:workers";

export interface Env {
  GLOBE: R2Bucket;
  SHARD_TRACKER: DurableObjectNamespace<ShardTracker>;
  MERGE_CONTAINER: DurableObjectNamespace<MergeContainer>;
  CF_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  MERGE_WEBHOOK_TOKEN?: string;
}

interface ShardPayload {
  city: string;
  runId: string;
  shard: number;
  shardCount: number;
  prefix: string;
  audited: number;
  blanks: number;
}

interface TrackerState {
  city: string;
  runId: string;
  shardCount: number;
  done: Record<string, { prefix: string; audited: number; blanks: number; at: string }>;
  merged: boolean;
  mergedAt?: string;
  mergeError?: string | null;
}

export class ShardTracker extends DurableObject<Env> {
  async recordShard(payload: ShardPayload) {
    const key = "shards";
    const state = (await this.ctx.storage.get<TrackerState>(key)) ?? {
      city: payload.city,
      runId: payload.runId,
      shardCount: payload.shardCount,
      done: {},
      merged: false,
    };

    state.done[String(payload.shard)] = {
      prefix: payload.prefix,
      audited: payload.audited,
      blanks: payload.blanks,
      at: new Date().toISOString(),
    };
    if (payload.shardCount > state.shardCount) state.shardCount = payload.shardCount;
    await this.ctx.storage.put(key, state);

    const doneCount = Object.keys(state.done).length;
    const readyToMerge = doneCount >= state.shardCount && !state.merged;
    return { doneCount, shardCount: state.shardCount, readyToMerge, merged: state.merged };
  }

  async markMerged(ok: boolean, error?: string) {
    const key = "shards";
    const state = await this.ctx.storage.get<TrackerState>(key);
    if (!state) return null;
    if (ok) {
      state.merged = true;
      state.mergedAt = new Date().toISOString();
      state.mergeError = null;
    } else {
      state.mergeError = (error || "merge failed").slice(0, 400);
    }
    await this.ctx.storage.put(key, state);
    return state;
  }

  async getStatus() {
    return (await this.ctx.storage.get("shards")) ?? null;
  }
}

// Container runtime: the image runs merge-container.mjs which listens on :8080
// and merges tmp/base-tiles/<city>/<runId>/ into data/base-tiles/<city>/ in R2.
export class MergeContainer extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const container = (this.ctx as unknown as { container?: any }).container;
    if (!container) {
      return new Response("No container is configured for this Durable Object", { status: 500 });
    }

    if (!container.running) {
      container.start({
        env: {
          CF_ACCOUNT_ID: this.env.CF_ACCOUNT_ID || "",
          R2_ACCESS_KEY_ID: this.env.R2_ACCESS_KEY_ID || "",
          R2_SECRET_ACCESS_KEY: this.env.R2_SECRET_ACCESS_KEY || "",
          R2_BUCKET: "globe",
        },
      });
    }

    const incoming = new URL(request.url);
    const body = request.method === "POST" ? await request.text() : undefined;

    // start() returns before the HTTP server is listening: poll the port until
    // the container answers (cold starts can take a while).
    const deadline = Date.now() + 100_000;
    let lastErr: unknown = null;
    while (Date.now() < deadline) {
      try {
        return await container.getTcpPort(8080).fetch("http://container" + incoming.pathname, {
          method: request.method,
          headers: { "content-type": "application/json" },
          body,
        });
      } catch (err) {
        lastErr = err;
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
    return new Response("Container not ready: " + String(lastErr), { status: 504 });
  }
}

function authorized(req: Request, env: Env): boolean {
  if (!env.MERGE_WEBHOOK_TOKEN) return true;
  return req.headers.get("authorization") === `Bearer ${env.MERGE_WEBHOOK_TOKEN}`;
}

async function triggerMerge(env: Env, city: string, runId: string, shardCount?: number): Promise<Response> {
  const id = env.MERGE_CONTAINER.idFromName(`${city}:${runId}`);
  const container = env.MERGE_CONTAINER.get(id);
  return container.fetch(
    new Request("http://container/merge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ city, runId, shardCount }),
    })
  );
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (req.method === "POST" && url.pathname === "/shard-done") {
      if (!authorized(req, env)) return new Response("Unauthorized", { status: 401 });
      const body = (await req.json()) as ShardPayload;
      if (!body.city || !body.runId) {
        return Response.json({ error: "city and runId are required" }, { status: 400 });
      }
      const tracker = env.SHARD_TRACKER.get(env.SHARD_TRACKER.idFromName(`${body.city}:${body.runId}`));
      const result = await tracker.recordShard(body);

      if (!result.readyToMerge) {
        return Response.json({ ...result, merge: "waiting" });
      }

      try {
        const res = await triggerMerge(env, body.city, body.runId, body.shardCount);
        const text = await res.text();
        if (!res.ok) {
          await tracker.markMerged(false, `container ${res.status}: ${text}`);
          return Response.json({ ...result, merge: "failed", status: res.status, detail: text }, { status: 502 });
        }
        await tracker.markMerged(true);
        return Response.json({ ...result, merge: "done", detail: text });
      } catch (err) {
        const msg = String(err);
        await tracker.markMerged(false, msg);
        return Response.json({ ...result, merge: "failed", detail: msg }, { status: 502 });
      }
    }

    if (req.method === "GET" && url.pathname.startsWith("/status/")) {
      const [, , city, runId] = url.pathname.split("/");
      if (!city || !runId) return Response.json({ error: "city and runId required" }, { status: 400 });
      const stub = env.SHARD_TRACKER.get(env.SHARD_TRACKER.idFromName(`${city}:${runId}`));
      return Response.json(await stub.getStatus());
    }

    if (req.method === "POST" && url.pathname.startsWith("/merge/")) {
      if (!authorized(req, env)) return new Response("Unauthorized", { status: 401 });
      const [, , city, runId] = url.pathname.split("/");
      if (!city || !runId) return Response.json({ error: "city and runId required" }, { status: 400 });
      try {
        const res = await triggerMerge(env, city, runId);
        const text = await res.text();
        return new Response(text, { status: res.status, headers: { "content-type": "application/json" } });
      } catch (err) {
        return Response.json({ error: String(err) }, { status: 502 });
      }
    }

    if (req.method === "GET" && url.pathname.startsWith("/tiles/")) {
      const key = "data/base-tiles/" + url.pathname.slice("/tiles/".length);
      const obj = await env.GLOBE.get(key);
      if (!obj) return new Response("Not found", { status: 404 });
      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      return new Response(obj.body, { headers });
    }

    return new Response("osm-base-tiles-merger", { status: 200 });
  },
};
