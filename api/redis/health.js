const REDIS_URL =
  process.env.PINKORI_KV_REST_API_URL ||
  process.env.UPSTASH_REDIS_REST_URL;

const REDIS_TOKEN =
  process.env.PINKORI_KV_REST_API_TOKEN ||
  process.env.UPSTASH_REDIS_REST_TOKEN;

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.status(405).json({ ok: false, error: "Method not allowed." });
    return;
  }

  if (!REDIS_URL || !REDIS_TOKEN) {
    res.status(503).json({
      ok: false,
      configured: false,
      error: "Redis environment variables are not configured."
    });
    return;
  }

  try {
    const response = await fetch(REDIS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${REDIS_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(["PING"])
    });

    const payload = await response.json();

    if (!response.ok || payload.error || payload.result !== "PONG") {
      console.error("PINKORI Studio Redis ping failed:", payload.error || response.status);
      res.status(502).json({
        ok: false,
        configured: true,
        connected: false,
        error: "Redis connection check failed."
      });
      return;
    }

    res.status(200).json({
      ok: true,
      configured: true,
      connected: true,
      provider: "Upstash Redis"
    });
  } catch (error) {
    console.error("PINKORI Studio Redis health check error:", error);
    res.status(502).json({
      ok: false,
      configured: true,
      connected: false,
      error: "Redis is temporarily unavailable."
    });
  }
};
