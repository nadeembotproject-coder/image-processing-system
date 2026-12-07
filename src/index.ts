export interface Env {
  DB: D1Database;
  JOBS_QUEUE: Queue;
  CONFIG: KVNamespace;
  IMAGES_BUCKET: R2Bucket;
  API_KEY?: string;
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, service: "image-processing-system", status: "starting" });
    }
    if (url.pathname.startsWith("/api/") && env.API_KEY &&
        request.headers.get("authorization") !== `Bearer ${env.API_KEY}`) {
      return json({ error: "unauthorized" }, 401);
    }
    if (request.method === "POST" && url.pathname === "/api/jobs") {
      return json({ error: "job_submission_not_ready", message: "Storage and schema setup is still in progress." }, 503);
    }
    return json({ error: "not_found" }, 404);
  },
};
