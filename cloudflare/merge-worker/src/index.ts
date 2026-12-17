import { DurableObject } from "cloudflare:workers";

export interface Env {
  GLOBE: R2Bucket;
  SHARD_TRACKER: DurableObjectNamespace<ShardTracker>;
  MERGE_CONTAINER: DurableObjectNamespace<MergeContainer>;
  MERGE_WEBHOOK_TOKEN?: string;
}

export class ShardTracker extends DurableObject<Env> {
  async recordShard(payload: {
    city: string;
    runId: string;
    shard: number;
    shardCount: number;
    prefix: string;
    audited: number;
    blanks: number;
  }) {
    const key = `shards`;
    const state = (await this.ctx.storage.get<{
      city: string;
      runId: string;
      shardCount: number;
      done: Record<string, { prefix: string; audited: number; blanks: number; at: string }>;
      merged?: boolean;
    }>(key)) ?? {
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
    await this.ctx.storage.put(key, state);

    const doneCount = Object.keys(state.done).length;
    const readyToMerge = doneCount >= state.shardCount && !state.merged;
    if (readyToMerge) {
      state.merged = true;
      await this.ctx.storage.put(key, state);
    }
    return { doneCount, shardCount: state.shardCount, readyToMerge };
  }

  async getStatus() {
    return (await this.ctx.storage.get("shards")) ?? null;
  }
}

export class MergeContainer extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    // @ts-expect-error Cloudflare Container runtime forwards to container port 8080
    return this.ctx.containerFetch(request, 8080);
  }
}

function authorized(req: Request, env: Env): boolean {
  if (!env.MERGE_WEBHOOK_TOKEN) return true;
  return req.headers.get("authorization") === `Bearer ${env.MERGE_WEBHOOK_TOKEN}`;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (req.method === "POST" && url.pathname === "/shard-done") {
      if (!authorized(req, env)) return new Response("Unauthorized", { status: 401 });
      const body = (await req.json()) as {
        city: string;
        runId: string;
        shard: number;
        shardCount: number;
        prefix: string;
        audited: number;
        blanks: number;
      };
      const id = env.SHARD_TRACKER.idFromName(`${body.city}:${body.runId}`);
      const stub = env.SHARD_TRACKER.get(id);
      const result = await stub.recordShard(body);

      if (result.readyToMerge) {
        const containerId = env.MERGE_CONTAINER.idFromName(`${body.city}:${body.runId}`);
        const container = env.MERGE_CONTAINER.get(containerId);
        await container.fetch(new Request("http://container/merge", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ city: body.city, runId: body.runId, shardCount: body.shardCount }),
        }));
      }
      return Response.json(result);
    }

    if (req.method === "GET" && url.pathname.startsWith("/status/")) {
      const [, , city, runId] = url.pathname.split("/");
      const stub = env.SHARD_TRACKER.get(env.SHARD_TRACKER.idFromName(`${city}:${runId}`));
      return Response.json(await stub.getStatus());
    }

    if (req.method === "POST" && url.pathname.startsWith("/merge/")) {
      if (!authorized(req, env)) return new Response("Unauthorized", { status: 401 });
      const [, , city, runId] = url.pathname.split("/");
      const container = env.MERGE_CONTAINER.get(env.MERGE_CONTAINER.idFromName(`${city}:${runId}`));
      return container.fetch(new Request("http://container/merge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ city, runId }),
      }));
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
