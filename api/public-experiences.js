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
    await Promise.all(experiences.map(async item => {
      const currentName = typeof item.developer === "string" ? item.developer.trim() : "";
      if ((!currentName || ["Discord user", "PINKORI Creator"].includes(currentName)) && item.ownerId) {
        try {
          const accountRaw = await redis(["GET", "pinkori:account:discord:" + item.ownerId]);
          if (accountRaw) {
            const account = JSON.parse(accountRaw) || {};
            item.developer = String(account.username || account.displayName || account.name || account.discordUsername || "PINKORI Creator").trim().slice(0, 60);
          }
        } catch (_) {
          // Creator metadata is optional; it must not take the entire catalog offline.
        }
      }
      item.genre = typeof item.genre === "string" ? item.genre : "";
      item.voiceChat = item.voiceChat === "Supported" ? "Supported" : "Not Supported";
      if (typeof item.id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(item.id)) {
        const prefix = "pinkori:game-stats:" + item.id;
        const cutoff = Date.now() - 90000;
        try {
          const counts = await Promise.all([
            redis(["ZREMRANGEBYSCORE", prefix + ":active", "-inf", String(cutoff)]),
            redis(["ZCARD", prefix + ":active"]),
            redis(["GET", prefix + ":visits"])
          ]);
          item.active = String(Number(counts[1]) || 0);
          item.visits = String(Number(counts[2]) || 0);
        } catch (_) {
          // Live statistics are optional; preserve the published game when stats are unavailable.
          item.active = "0";
          item.visits = "0";
        }
      } else {
        item.active = "0";
        item.visits = "0";
      }
    }));
    return res.status(200).json({ ok: true, experiences });
  } catch (error) {
    console.error("PINKORI public catalog error:", error);
    return res.status(500).json({ error: "Could not load the public game catalog." });
  }
};
