const REDIS_URL = process.env.PINKORI_KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.PINKORI_KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const ACTIVE_TTL_SECONDS = 90;

async function redis(command) {
  const response = await fetch(REDIS_URL, {
    method: "POST",
    headers: { Authorization: "Bearer " + REDIS_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(command)
  });
  const payload = await response.json();
  if (!response.ok || payload.error) throw new Error("Storage request failed");
  return payload.result;
}
function send(res, status, data) {
  return res.status(status).json(data);
}
function validId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);
}
function keys(id) {
  const prefix = "pinkori:game-stats:" + id;
  return { active: prefix + ":active", visits: prefix + ":visits" };
}
async function readStats(id) {
  const key = keys(id);
  const cutoff = Date.now() - ACTIVE_TTL_SECONDS * 1000;
  await redis(["ZREMRANGEBYSCORE", key.active, "-inf", String(cutoff)]);
  const values = await Promise.all([redis(["ZCARD", key.active]), redis(["GET", key.visits])]);
  return { active: Number(values[0]) || 0, visits: Number(values[1]) || 0 };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (!["GET", "POST"].includes(req.method)) return send(res, 405, { error: "Method not allowed." });
  if (!REDIS_URL || !REDIS_TOKEN) return send(res, 503, { error: "Game statistics storage is not configured." });

  try {
    if (req.method === "GET") {
      const id = typeof req.query?.id === "string" ? req.query.id : "";
      if (!validId(id)) return send(res, 400, { error: "A valid game id is required." });
      return send(res, 200, { ok: true, ...(await readStats(id)) });
    }

    const body = req.body && typeof req.body === "object" ? req.body : {};
    const id = typeof body.id === "string" ? body.id : "";
    const session = typeof body.session === "string" ? body.session : "";
    const action = body.action;
    if (!validId(id)) return send(res, 400, { error: "A valid game id is required." });
    if (!/^[A-Za-z0-9_-]{20,80}$/.test(session)) return send(res, 400, { error: "A valid play session is required." });
    const key = keys(id);
    const now = Date.now();

    if (action === "join" || action === "heartbeat") {
      await redis(["ZADD", key.active, String(now), session]);
      await redis(["EXPIRE", key.active, String(ACTIVE_TTL_SECONDS * 2)]);
      return send(res, 200, { ok: true, ...(await readStats(id)) });
    }
    if (action === "leave") {
      const removed = Number(await redis(["ZREM", key.active, session])) || 0;
      if (removed > 0) await redis(["INCR", key.visits]);
      return send(res, 200, { ok: true, ...(await readStats(id)), recorded: removed > 0 });
    }
    return send(res, 400, { error: "Unknown statistics action." });
  } catch (error) {
    console.error("PINKORI game statistics API error:", error);
    return send(res, 500, { error: "Could not update game statistics." });
  }
};
