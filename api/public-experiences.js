const REDIS_URL = process.env.PINKORI_KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.PINKORI_KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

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

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed." });
  if (!REDIS_URL || !REDIS_TOKEN) return res.status(503).json({ error: "Public catalog storage is not configured." });
  try {
    const raw = await redis(["GET", "pinkori:studio:public-experiences"]);
    let experiences = [];
    if (raw) {
      try { experiences = JSON.parse(raw); } catch (_) { experiences = []; }
    }
    if (!Array.isArray(experiences)) experiences = [];
    experiences = experiences.filter(item => item && item.visibility !== "private");
    return res.status(200).json({ ok: true, experiences });
  } catch (error) {
    console.error("PINKORI public catalog error:", error);
    return res.status(500).json({ error: "Could not load the public game catalog." });
  }
};
