import path from "node:path";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { ZodError } from "zod";
import { loadEnv, type Env } from "./env.js";
import { attachUser } from "./auth.js";
import { closedGameGuard } from "./services/gameOpen.js";
import { prisma } from "./db.js";
import { authRoutes } from "./routes/auth.js";
import { googleRoutes } from "./routes/google.js";
import { gameRoutes } from "./routes/games.js";
import { teamRoutes } from "./routes/teams.js";
import { deedRoutes } from "./routes/deeds.js";
import { teamMapRoutes } from "./routes/teamMap.js";
import { cityRoutes } from "./routes/cities.js";
import { battleRoutes } from "./routes/battles.js";
import { wallRoutes } from "./routes/wall.js";
import { recipientRoutes } from "./routes/recipients.js";
import { diplomacyRoutes } from "./routes/diplomacy.js";
import { sweep } from "./services/battles.js";
import { expirePeaces } from "./services/peace.js";
import { expireVisits } from "./services/visits.js";
import { visitRoutes } from "./routes/visits.js";
import { initMail } from "./services/mail.js";
import { initNotify } from "./services/notify.js";
import { initPush } from "./services/push.js";
import { pushRoutes } from "./routes/push.js";
import { uiMetricRoutes } from "./routes/uiMetrics.js";
import { supportRoutes } from "./routes/support.js";
import { recordResponse } from "./services/stats.js";
import { eventRoutes } from "./routes/events.js";
import { avatarRoutes } from "./routes/avatars.js";
import { journalRoutes } from "./routes/journal.js";
import { awardRoutes } from "./routes/awards.js";
import { adminUserRoutes } from "./routes/adminUsers.js";
import { recomputeActiveGames } from "./services/awards.js";
import { quarryRoutes } from "./routes/quarry.js";
import { tradeRoutes } from "./routes/trades.js";
import { wreckRoutes } from "./routes/wrecks.js";

declare module "fastify" {
  interface FastifyInstance {
    config: Env;
  }
}

export async function buildApp(envOverrides: Partial<Record<keyof Env, string>> = {}) {
  const config = loadEnv(envOverrides);
  const app = Fastify({
    logger: config.NODE_ENV === "test" ? false : { level: config.NODE_ENV === "production" ? "info" : "debug" },
    trustProxy: true,
  });
  app.decorate("config", config);
  initMail(config);
  initNotify(config.PUBLIC_URL, (e, msg) => app.log.error(e, msg));
  initPush(config.PUBLIC_URL, config.NODE_ENV, (e, msg) => app.log.error(e, msg));

  await app.register(cookie, { secret: config.SESSION_SECRET });
  await app.register(rateLimit, { global: false });
  app.addHook("preHandler", attachUser);
  // Завершённая партия закрыта для изменений (решение владельца 03.12, services/gameOpen.ts): одна проверка на все маршруты.
  app.addHook("preHandler", closedGameGuard);
  // Время ответа и ошибки для дашборда суперадмина (только /api, без содержимого запросов).
  app.addHook("onResponse", (request, reply, done) => {
    if (request.url.startsWith("/api/")) recordResponse(reply.statusCode, reply.elapsedTime, request.routeOptions?.url ?? request.url.split("?")[0] ?? "");
    done();
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: "validation", message: "Проверьте поля", issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    }
    app.log.error(error);
    const err = error as { statusCode?: number; message?: string };
    const status = err.statusCode ?? 500;
    return reply.code(status).send({ error: status === 500 ? "internal" : "error", message: status === 500 ? "Внутренняя ошибка" : err.message ?? "Ошибка" });
  });

  app.get("/api/health", async () => ({ ok: true, version: process.env.APP_VERSION ?? "dev" }));
  await app.register(authRoutes);
  await app.register(googleRoutes);
  await app.register(pushRoutes);
  await app.register(uiMetricRoutes);
  await app.register(supportRoutes);
  await app.register(gameRoutes);
  await app.register(teamRoutes);
  await app.register(deedRoutes);
  await app.register(teamMapRoutes);
  await app.register(cityRoutes);
  await app.register(battleRoutes);
  await app.register(wallRoutes);
  await app.register(visitRoutes);
  await app.register(diplomacyRoutes);
  await app.register(quarryRoutes);
  await app.register(tradeRoutes);
  await app.register(wreckRoutes);
  await app.register(recipientRoutes);
  await app.register(journalRoutes);
  await app.register(awardRoutes);
  await app.register(adminUserRoutes);
  // Таймеры битв: сгоревшие атаки и просроченные обороны проверяются раз в минуту.
  if (config.NODE_ENV !== "test") {
    // Таймеры не должны зависеть от перезапуска сервера: первый проход — сразу после старта.
    setTimeout(() => { sweep().catch((e) => app.log.error(e, "battle sweep failed")); }, 5_000);
    // Награды (решение владельца 29.10): при старте — пересчёт по всей истории идущих игр, дальше раз в час как страховка.
    setTimeout(() => { recomputeActiveGames().catch((e) => app.log.error(e, "awards recompute failed")); }, 8_000);
    const awardsTimer = setInterval(() => { recomputeActiveGames().catch((e) => app.log.error(e, "awards recompute failed")); }, 3_600_000);
    app.addHook("onClose", async () => clearInterval(awardsTimer));
    const timer = setInterval(() => { sweep().catch((e) => app.log.error(e, "battle sweep failed")); expirePeaces().catch((e) => app.log.error(e, "peace expiry failed")); expireVisits().catch((e) => app.log.error(e, "visit expiry failed")); }, 60_000);
    app.addHook("onClose", async () => clearInterval(timer));
    // Истёкшие сессии (ревизия скорости, этап 2): раньше удалялись только при выходе и смене пароля и копились в базе и её
    // копиях. Уборка — через минуту после запуска и дальше раз в сутки.
    const dropSessions = () => { prisma.session.deleteMany({ where: { expiresAt: { lt: new Date() } } }).then((r) => { if (r.count) app.log.info({ count: r.count }, "expired sessions removed"); }).catch((e) => app.log.error(e, "session cleanup failed")); };
    const sessionsFirst = setTimeout(dropSessions, 60_000), sessionsTimer = setInterval(dropSessions, 86_400_000);
    app.addHook("onClose", async () => { clearTimeout(sessionsFirst); clearInterval(sessionsTimer); });
  }
  await app.register(eventRoutes);
  await app.register(avatarRoutes);

  // Раздача собранного веб-клиента (в продакшене); все не-API пути отдают index.html (SPA).
  if (config.WEB_DIST) {
    const root = path.resolve(config.WEB_DIST);
    await app.register(fastifyStatic, {
      root, prefix: "/",
      // Файлы программы сжимаются один раз при сборке (apps/web/scripts/precompress.mjs кладёт рядом .br и .gz) и отдаются
      // готовыми: brotli на треть плотнее gzip, а прокси не сжимает один и тот же файл заново каждому телефону.
      preCompressed: true,
      // Ассеты Vite с хешем в имени — кешировать навсегда; картинки — на месяц; оболочка (index.html, sw.js, манифест) — всегда свежая.
      setHeaders: (res, filePath) => {
        if (/[\\/]assets[\\/]/.test(filePath)) res.header("Cache-Control", "public, max-age=31536000, immutable");
        else if (/[\\/]img[\\/]/.test(filePath) || /\.(png|ico|webp|jpg)$/.test(filePath)) res.header("Cache-Control", "public, max-age=2592000, stale-while-revalidate=86400");
        // Шрифты не меняются: как картинки, на месяц (раньше перепроверялись при каждом запуске — текст «перещёлкивался»).
        else if (/[\\/]fonts[\\/]/.test(filePath)) res.header("Cache-Control", "public, max-age=2592000, stale-while-revalidate=86400");
        else res.header("Cache-Control", "no-cache");
      },
    });
    app.setNotFoundHandler(async (request, reply) => {
      if (request.url.startsWith("/api/")) return reply.code(404).send({ error: "not_found" });
      // Несуществующий файл — честное «нет файла», а не главная страница с кодом «успех» (ревизия 15.11): иначе старая
      // вкладка после выкладки получала HTML вместо куска программы, а сервис-воркер мог запомнить страницу «как картинку».
      const pathOnly = request.url.split("?")[0] ?? "";
      if (/^\/(assets|img|fonts)\//.test(pathOnly) || /\.(js|mjs|css|map|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|mp4|webm|mp3|m4a|json|webmanifest|txt|xml)$/i.test(pathOnly)) {
        reply.header("Cache-Control", "no-store");
        return reply.code(404).type("text/plain; charset=utf-8").send("Not found");
      }
      reply.header("Cache-Control", "no-cache");
      return reply.sendFile("index.html");
    });
  }

  return app;
}
