import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db.js";
import { requireUser } from "../auth.js";
import { err } from "../services/i18n.js";
import { gameClosed } from "../services/gameOpen.js";
import { defineView } from "../services/views.js";
import { isLeader, requireActiveMember, requireAdmin, requireMember } from "./teamMap.js";
import { activityBoard, feed, feedOlder, FEED_PAGE, journalTaskIds, personalFeed, seasonBook, serviceStats } from "../services/journal.js";
import { breakPeace, decidePeace, peaceView, proposePeace } from "../services/peace.js";
import { adminOrObserver } from "../services/access.js";

/** Лента команды, «Моё служение», доска активности и журнал для администратора, «Книга сезона», летопись, мир. */
// Готовые ответы (services/views.ts): лента — по записям летописи, мир — по событиям мира и команд.
const feedView = defineView("feed", { scope: "team", events: ["journal"], compute: (gameId, teamId) => feed(gameId, teamId) });
const peaceCached = defineView("peace", { scope: "team", events: ["peace", "teams"], compute: (gameId, teamId) => peaceView(gameId, teamId) });

export async function journalRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("preHandler", requireUser);

  /**
   * Летопись команды: события своей команды, новости для всех и личные записи участника. Без параметров — последние 60
   * записей; с `beforeAt` и `beforeId` (время и id последней показанной) — следующие 60, не старше 15 дней (решение
   * владельца 14.11: «по 60 штук раскрывается, потом ещё 60»). `more` — есть ли что раскрывать дальше.
   */
  app.get("/api/games/:id/feed", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    const q = z.object({ beforeAt: z.coerce.number().int().positive().optional(), beforeId: z.string().max(40).optional() }).parse(request.query);
    if (q.beforeAt) return await feedOlder(id, m.team.id, request.user!.id, { at: q.beforeAt, id: q.beforeId ?? "" });
    // Личные записи участника (решение владельца 01.11) — поверх ленты команды, по времени.
    const [team, personal] = await Promise.all([feedView(id, m.team.id), personalFeed(id, request.user!.id)]);
    // Полная первая страница: дальше могут быть ещё записи. Личные записи старше её края придут своей страницей — иначе
    // они стояли бы в конце списка не на своём месте.
    const edge = team.length >= FEED_PAGE ? team[team.length - 1]! : null;
    const mine = edge ? personal.filter((p) => p.at >= edge.at) : personal;
    const more = edge ? (await feedOlder(id, m.team.id, request.user!.id, edge, 1)).items.length > 0 : false;
    return { items: mine.length ? [...team, ...mine].sort((a, b) => b.at - a.at) : team, more };
  });

  /** «Моё служение»: сводка участника. */
  app.get("/api/games/:id/my-service", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    // Сводка за все команды человека в игре: выбывшую и новую (решение владельца 10.11).
    const teamIds = (await prisma.membership.findMany({ where: { userId: request.user!.id, team: { gameId: id } }, select: { teamId: true } })).map((x) => x.teamId);
    return await serviceStats(id, request.user!.id, teamIds);
  });

  /** Администратор: доска активности участников. */
  /**
   * Общий топ участников для всех игроков (решение владельца 30.09): те же числа, что на доске активности администратора,
   * но без роли и времени последней активности. Отдаются все участники (решение владельца 07.10: не только десятка) и строка самого игрока с его местом.
   */
  app.get("/api/games/:id/top", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    const rows = (await activityBoard(id)).map((r, i) => ({ rank: i + 1, userId: r.userId, teamId: r.teamId, name: r.displayName || r.nickname, team: r.team, color: r.color, avatarId: r.avatarId, userAvatarId: r.userAvatarId, deeds: r.deeds, tasks: r.tasks + r.orders, cities: r.cities, verses: r.verses, trips: r.trips }));
    const me = rows.find((r) => r.userId === request.user!.id) ?? null;
    return { rows, me, total: rows.length };
  });

  app.get("/api/games/:id/activity", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await requireAdmin(request, reply, id))) return;
    return { rows: await activityBoard(id) };
  });

  /** Администратор: журнал событий игры. */
  app.get("/api/games/:id/journal", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await requireAdmin(request, reply, id))) return;
    const rows = await prisma.journal.findMany({ where: { gameId: id }, orderBy: { createdAt: "desc" }, take: 200 });
    const teams = await prisma.team.findMany({ where: { gameId: id }, select: { id: true, name: true, color: true, avatarId: true } });
    const taskIdOf = await journalTaskIds(id, rows);
    return { items: rows.map((r) => ({ id: r.id, kind: r.kind, vars: r.vars, text: r.text, everyone: r.everyone, teamId: r.teamId, at: r.createdAt.getTime(), taskId: taskIdOf(r) })), teams };
  });


  /** «Книга сезона»: администратору — всегда, участникам — после завершения игры (итоги видят все, решение владельца 19.09). */
  app.get("/api/games/:id/season-book", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await prisma.game.findUnique({ where: { id }, select: { status: true, admins: { select: { userId: true } }, teams: { select: { members: { select: { userId: true } } } } } });
    if (!game) return reply.code(404).send({ error: "not_found", message: err(request, "Игра не найдена") });
    const uid = request.user!.id;
    const isAdmin = adminOrObserver(request, game.admins);
    const isMember = game.teams.some((t) => t.members.some((m) => m.userId === uid));
    if (!isAdmin && !(isMember && game.status === "FINISHED")) return reply.code(403).send({ error: "forbidden", message: err(request, isMember ? "Книга сезона откроется участникам после завершения игры" : "Нет доступа") });
    return await seasonBook(id);
  });

  /** Мир: отношения с другими командами. */
  app.get("/api/games/:id/peace", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    // Признаки «можно сделать» в завершённой игре ложные (решение владельца 03.12, services/gameOpen.ts): иначе на экране кнопки, которые отвечают отказом.
    const [teams, closed] = await Promise.all([peaceCached(id, m.team.id), gameClosed(id)]);
    if (closed) return { canSpeak: false, teams: teams.map((t) => ({ ...t, breakable: false })) };
    return { canSpeak: isLeader(m) || m.gameRole === "AMBASSADOR", teams };
  });
  app.post("/api/games/:id/peace", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!isLeader(m) && m.gameRole !== "AMBASSADOR") return reply.code(403).send({ error: "forbidden", message: err(request, "Мир предлагает капитан, заместитель или посол") });
    // Срок мира (решение владельца 22.10): только на число дней, 1–365; «до конца игры» владелец исключил в тот же день.
    const body = z.object({ teamId: z.string().min(1), days: z.number().int().min(1).max(365) }).parse(request.body);
    const r = await proposePeace(id, m.team.id, body.teamId, body.days);
    if (!r.ok) return reply.code(409).send({ error: "conflict", message: err(request, r.message, r.vars) });
    return { ok: true };
  });
  app.post("/api/games/:id/peace/:peaceId/:action", async (request, reply) => {
    const { id, peaceId, action } = request.params as { id: string; peaceId: string; action: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!isLeader(m) && m.gameRole !== "AMBASSADOR") return reply.code(403).send({ error: "forbidden", message: err(request, "Решение о мире принимает капитан, заместитель или посол") });
    const r = action === "accept" ? await decidePeace(id, peaceId, m.team.id, true) : action === "decline" ? await decidePeace(id, peaceId, m.team.id, false) : action === "break" ? await breakPeace(id, peaceId, m.team.id) : null;
    if (!r) return reply.code(404).send({ error: "not_found", message: err(request, "Действие не найдено") });
    if (!r.ok) return reply.code(409).send({ error: "conflict", message: err(request, r.message, r.vars) });
    return { ok: true };
  });
}
