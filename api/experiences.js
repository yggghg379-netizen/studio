const REDIS_URL = process.env.PINKORI_KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.PINKORI_KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const ALLOWED_ORIGINS = [process.env.PINKORI_STUDIO_ORIGIN, "https://pinkoristudio.vercel.app"].filter(Boolean);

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
function send(res, status, data) { res.status(status).json(data); }
function normalizeDeveloper(value, fallback) {
  const name = typeof value === "string" ? value.trim() : "";
  return !name || ["Discord user", "PINKORI Creator"].includes(name) ? fallback : name;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const origin = req.headers.origin;
  // Same-origin GET requests may omit the Origin header. GET only reads
  // account data and is still protected by the required Bearer session token.
  if (origin && !ALLOWED_ORIGINS.includes(origin)) return send(res, 403, { error: "Origin is not allowed." });
  if (!origin && req.method !== "GET") return send(res, 403, { error: "Origin is not allowed." });
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") { res.status(204).end(); return; }
  if (!["GET", "POST", "PATCH", "DELETE"].includes(req.method)) { res.setHeader("Allow", "GET, POST, PATCH, DELETE, OPTIONS"); return send(res, 405, { error: "Method not allowed." }); }
  if (!REDIS_URL || !REDIS_TOKEN) return send(res, 503, { error: "Studio storage is not configured." });

  try {
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!/^[A-Za-z0-9_-]{30,150}$/.test(token)) return send(res, 401, { error: "Sign in again to continue." });
    const crypto = require("crypto");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const sessionRaw = await redis(["GET", "pinkori:api-session:" + tokenHash]);
    if (!sessionRaw) return send(res, 401, { error: "Your session has expired. Sign in again." });
    const session = JSON.parse(sessionRaw);
    if (!session.discordId) return send(res, 401, { error: "Invalid account session." });

    // Enforce moderation server-side. Hiding the Studio UI alone is not an access control.
    const banRaw = await redis(["GET", "pinkori:moderation:ban:" + session.discordId]);
    if (banRaw) {
      let ban;
      try { ban = JSON.parse(banRaw); } catch (_) { return send(res, 503, { error: "Could not verify account moderation status." }); }
      if (ban && (!ban.expiresAt || Date.parse(ban.expiresAt) > Date.now())) {
        return send(res, 403, { code: "ACCOUNT_BANNED", error: "This account is banned from PINKORI Studio.", ban });
      }
    }

    const key = "pinkori:studio:experiences:" + session.discordId;
    const publicKey = "pinkori:studio:public-experiences";
    const accountRaw = await redis(["GET", "pinkori:account:discord:" + session.discordId]);
    let account = {};
    if (accountRaw) { try { account = JSON.parse(accountRaw) || {}; } catch (_) { account = {}; } }
    const creatorName = String(account.username || account.displayName || account.name || account.discordUsername || ("Creator " + String(session.discordId).slice(-6))).trim().slice(0, 60);
    let projects = [];
    const stored = await redis(["GET", key]);
    if (stored) { try { projects = JSON.parse(stored); } catch (_) { projects = []; } }
    if (!Array.isArray(projects)) projects = [];

    if (req.method === "GET") {
      let changed = false;
      for (const project of projects) {
        if (!project) continue;
        if (!project.ownerId) { project.ownerId = session.discordId; changed = true; }
        if (!project.developer || ["Discord user", "PINKORI Creator"].includes(project.developer)) {
          project.developer = creatorName;
          changed = true;
        }
        if (typeof project.maturity === "string") {
          const migrated = project.maturity === "Light" ? "Minimal"
            : project.maturity === "Moderate" ? "Mild"
            : project.maturity === "Strict" ? "Moderate"
            : project.maturity;
          if (migrated !== project.maturity) { project.maturity = migrated; changed = true; }
        }
      }
      if (changed) await redis(["SET", key, JSON.stringify(projects)]);
      const publicRaw = await redis(["GET", publicKey]);
      let publicItems = [];
      if (publicRaw) { try { publicItems = JSON.parse(publicRaw); } catch (_) { publicItems = []; } }
      if (!Array.isArray(publicItems)) publicItems = [];
      const ownedIds = new Set(projects.map(project => project && project.id).filter(Boolean));
      publicItems = publicItems.filter(item => item && !ownedIds.has(item.id));
      for (const project of projects) {
        if (project && project.visibility === "public" && project.archived !== true && project.surveyCompleted === true && project.maturitySurveyVersion === 2) publicItems.unshift({
          id: project.id, title: project.title, description: project.description,
          image: project.image || "", developer: normalizeDeveloper(project.developer, creatorName),
          genre: project.genre || "", voiceChat: project.voiceChat === true ? "Supported" : "Not Supported", ownerId: session.discordId,
          maturity: project.surveyCompleted === true && project.maturitySurveyVersion === 2 ? project.maturity : "Not rated",
          visibility: "public", createdAt: project.createdAt, updatedAt: project.updatedAt,
          featured: true, chart: true
        });
      }
      await redis(["SET", publicKey, JSON.stringify(publicItems)]);
      return send(res, 200, { ok: true, experiences: projects });
    }

    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (req.method === "DELETE") {
      const deleteId = typeof body.id === "string" ? body.id : "";
      const deleteIndex = projects.findIndex(item => item && item.id === deleteId);
      if (deleteIndex < 0) return send(res, 404, { error: "Experience not found." });
      projects.splice(deleteIndex, 1);
      await redis(["SET", key, JSON.stringify(projects)]);
      const allPublicRaw = await redis(["GET", "pinkori:studio:public-experiences"]);
      let allPublic = [];
      if (allPublicRaw) { try { allPublic = JSON.parse(allPublicRaw); } catch (_) { allPublic = []; } }
      if (!Array.isArray(allPublic)) allPublic = [];
      await redis(["SET", "pinkori:studio:public-experiences", JSON.stringify(allPublic.filter(item => item && item.id !== deleteId))]);
      return send(res, 200, { ok: true, deletedId: deleteId });
    }
    if (req.method === "POST") {
      const title = typeof body.title === "string" ? body.title.trim().slice(0, 60) : "";
      const description = typeof body.description === "string" ? body.description.trim().slice(0, 1200) : "";
      const image = typeof body.image === "string" ? body.image : "";
      if (title.length < 2) return send(res, 400, { error: "Game name must contain at least 2 characters." });
      if (!description) return send(res, 400, { error: "Add a game description." });
      if (image && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(image) || image.length > 1500000)) return send(res, 400, { error: "Upload an image smaller than 1 MB." });
      const developer = creatorName;
      const genre = typeof body.genre === "string" ? body.genre.trim().slice(0, 40) : "";
      const project = { id: crypto.randomUUID(), title, description, image, developer, genre, voiceChat: false, ownerId: session.discordId, visibility: "private", published: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), maturity: null, surveyCompleted: false };
      projects.unshift(project);
      await redis(["SET", key, JSON.stringify(projects)]);
      return send(res, 201, { ok: true, experience: project });
    }

    const id = typeof body.id === "string" ? body.id : "";
    const index = projects.findIndex(item => item && item.id === id);
    if (index < 0) return send(res, 404, { error: "Experience not found." });
    const project = projects[index];
    if (body.action === "voiceChat") {
      if (typeof body.enabled !== "boolean") return send(res, 400, { error: "Choose whether Voice Chat is enabled." });
      if (project.ownerId && project.ownerId !== session.discordId) return send(res, 403, { error: "You cannot change another creator's experience." });
      project.ownerId = session.discordId;
      project.voiceChat = body.enabled;
      const allPublicRaw = await redis(["GET", publicKey]);
      let allPublic = [];
      if (allPublicRaw) { try { allPublic = JSON.parse(allPublicRaw); } catch (_) { allPublic = []; } }
      if (!Array.isArray(allPublic)) allPublic = [];
      const publicIndex = allPublic.findIndex(item => item && item.id === project.id);
      if (publicIndex >= 0) allPublic[publicIndex].voiceChat = body.enabled ? "Supported" : "Not Supported";
      await redis(["SET", publicKey, JSON.stringify(allPublic)]);
    } else if (body.action === "visibility") {
      const visibility = body.visibility === "public" ? "public" : body.visibility === "private" ? "private" : "";
      if (!visibility) return send(res, 400, { error: "Choose public or private visibility." });
      if (project.ownerId && project.ownerId !== session.discordId) return send(res, 403, { error: "You cannot change another creator's experience." });
      if (visibility === "public" && (project.surveyCompleted !== true || project.maturitySurveyVersion !== 2)) return send(res, 403, { code: "MATURITY_SURVEY_REQUIRED", error: "Complete the Maturity Survey before publishing this experience." });
      project.ownerId = session.discordId;
      project.developer = creatorName;
      project.visibility = visibility;
      const allPublicRaw = await redis(["GET", publicKey]);
      let allPublic = [];
      if (allPublicRaw) { try { allPublic = JSON.parse(allPublicRaw); } catch (_) { allPublic = []; } }
      if (!Array.isArray(allPublic)) allPublic = [];
      allPublic = allPublic.filter(item => item && item.id !== project.id);
      if (visibility === "public" && project.archived !== true) {
        allPublic.unshift({
          id: project.id, title: project.title, description: project.description,
          image: project.image || "", developer: normalizeDeveloper(project.developer, creatorName), genre: project.genre || "", voiceChat: project.voiceChat === true ? "Supported" : "Not Supported", ownerId: session.discordId,
          maturity: project.surveyCompleted === true && project.maturitySurveyVersion === 2 ? project.maturity : "Not rated", visibility: "public",
          createdAt: project.createdAt, updatedAt: project.updatedAt,
          featured: true, chart: true
        });
      }
      await redis(["SET", publicKey, JSON.stringify(allPublic)]);
    } else if (body.action === "archive") {
      if (typeof body.archived !== "boolean") return send(res, 400, { error: "Choose whether the experience is archived." });
      if (project.ownerId && project.ownerId !== session.discordId) return send(res, 403, { error: "You cannot change another creator's experience." });
      project.ownerId = session.discordId;
      project.archived = body.archived;
      const allPublicRaw = await redis(["GET", publicKey]);
      let allPublic = [];
      if (allPublicRaw) { try { allPublic = JSON.parse(allPublicRaw); } catch (_) { allPublic = []; } }
      if (!Array.isArray(allPublic)) allPublic = [];
      allPublic = allPublic.filter(item => item && item.id !== project.id);
      if (!body.archived && project.visibility === "public" && project.surveyCompleted === true && project.maturitySurveyVersion === 2) {
        allPublic.unshift({
          id: project.id, title: project.title, description: project.description,
          image: project.image || "", developer: normalizeDeveloper(project.developer, creatorName),
          genre: project.genre || "", voiceChat: project.voiceChat === true ? "Supported" : "Not Supported",
          ownerId: session.discordId, maturity: project.surveyCompleted === true && project.maturitySurveyVersion === 2 ? project.maturity : "Not rated",
          visibility: "public", createdAt: project.createdAt, updatedAt: project.updatedAt,
          featured: true, chart: true
        });
      }
      await redis(["SET", publicKey, JSON.stringify(allPublic)]);
    } else if (body.action === "survey") {
      if (project.ownerId && project.ownerId !== session.discordId) return send(res, 403, { error: "You cannot change another creator's experience." });
      const answers = Array.isArray(body.answers) ? body.answers : [];
      if (body.version !== 2 || answers.length !== 25 || answers.some(value => !Number.isInteger(value) || value < 0 || value > 3)) return send(res, 400, { code: "MATURITY_SURVEY_INVALID", error: "Complete all 25 maturity questions using the current survey." });
      const score = answers.reduce((sum, value) => sum + value, 0);
      const highRiskQuestions = [2,3,4,5,7,8,10,11,17,22];
      const severeContent = highRiskQuestions.some(index => answers[index] === 3);
      project.maturity = severeContent || score >= 34 ? "Moderate" : score >= 13 ? "Mild" : "Minimal";
      project.maturitySurveyVersion = 2;
      project.maturityAnswers = answers;
      project.maturitySurveyCompletedAt = new Date().toISOString();
      project.surveyCompleted = true;
      if (project.visibility === "public" && project.archived !== true) {
        const allPublicRaw = await redis(["GET", publicKey]);
        let allPublic = [];
        if (allPublicRaw) { try { allPublic = JSON.parse(allPublicRaw); } catch (_) { allPublic = []; } }
        if (!Array.isArray(allPublic)) allPublic = [];
        const publicIndex = allPublic.findIndex(item => item && item.id === project.id);
        const publicProject = {
          id: project.id, title: project.title, description: project.description,
          image: project.image || "", developer: normalizeDeveloper(project.developer, creatorName), genre: project.genre || "", voiceChat: project.voiceChat === true ? "Supported" : "Not Supported", ownerId: session.discordId,
          maturity: project.surveyCompleted === true && project.maturitySurveyVersion === 2 ? project.maturity : "Not rated", visibility: "public",
          createdAt: project.createdAt, updatedAt: new Date().toISOString(),
          featured: true, chart: true
        };
        if (publicIndex >= 0) allPublic[publicIndex] = publicProject;
        else allPublic.unshift(publicProject);
        await redis(["SET", publicKey, JSON.stringify(allPublic)]);
      }
    } else {
      if (typeof body.title === "string") project.title = body.title.trim().slice(0, 60);
      if (typeof body.description === "string") project.description = body.description.trim().slice(0, 1200);
      if (typeof body.genre === "string") project.genre = body.genre.trim().slice(0, 40);
      if (typeof body.image === "string" && body.image) {
        if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(body.image) || body.image.length > 1500000) return send(res, 400, { error: "Upload an image smaller than 1 MB." });
        project.image = body.image;
      }
    }
    project.updatedAt = new Date().toISOString();
    projects[index] = project;
    if (project.visibility === "public" && project.archived !== true && project.surveyCompleted === true && project.maturitySurveyVersion === 2 && body.action !== "visibility" && body.action !== "survey") {
      const allPublicRaw = await redis(["GET", publicKey]);
      let allPublic = [];
      if (allPublicRaw) { try { allPublic = JSON.parse(allPublicRaw); } catch (_) { allPublic = []; } }
      if (!Array.isArray(allPublic)) allPublic = [];
      const publicIndex = allPublic.findIndex(item => item && item.id === project.id);
      const publicProject = {
        id: project.id, title: project.title, description: project.description,
        image: project.image || "", developer: normalizeDeveloper(project.developer, creatorName), genre: project.genre || "", voiceChat: project.voiceChat === true ? "Supported" : "Not Supported", ownerId: session.discordId,
        maturity: project.surveyCompleted === true && project.maturitySurveyVersion === 2 ? project.maturity : "Not rated", visibility: "public",
        createdAt: project.createdAt, updatedAt: project.updatedAt,
        featured: true, chart: true
      };
      if (publicIndex >= 0) allPublic[publicIndex] = publicProject;
      else allPublic.unshift(publicProject);
      await redis(["SET", publicKey, JSON.stringify(allPublic)]);
    }
    await redis(["SET", key, JSON.stringify(projects)]);
    return send(res, 200, { ok: true, experience: project });
  } catch (error) {
    console.error("PINKORI Studio experiences API error:", error);
    return send(res, 500, { error: "Could not save your experiences right now." });
  }
};
