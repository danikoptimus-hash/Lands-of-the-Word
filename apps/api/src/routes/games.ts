import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { generateMap, MapGenError } from "@lotw/domain";
import { prisma } from "../db.js";
import { defineView } from "../services/views.js";
import { publish } from "../services/events.js";
import { dropStaticMap } from "../services/gameMap.js";
import { requireUser } from "../auth.js";
import { err } from "../services/i18n.js";
import { effectiveNodeCount, recommendedDeedCount } from "./deeds.js";
import { finishGame, leader, standings, victoryOf } from "../services/game.js";
import { locked } from "../services/lock.js";
import { setSettings } from "../services/gameSettings.js";
import { ensureFrontier } from "../services/teamMap.js";
import { assignRecipients, ensureCityCodes } from "../services/recipients.js";
import { rulesOf, rulesPatchSchema } from "../services/rules.js";
import { adminOrObserver, isObserver } from "../services/access.js";
import { markGameClosed } from "../services/gameOpen.js";

const createBody = z.object({
  name: z.string().trim().min(2).max(80),
  teamCount: z.number().int().min(2).max(12),
  /** Часовой пояс устройства создателя (решение владельца 19.10): становится поясом игры вместо общего «Asia/Tashkent». */
  timeZone: z.string().trim().min(1).max(64).optional(),
  settings: z
    .object({
      nodeCount: z.number().int().min(200).max(600).default(250),
      cityGap: z.number().int().min(2).max(4).default(2),
      equidistantStarts: z.boolean().default(false),
      maxStartDistanceDiff: z.number().int().min(0).max(6).default(3),
      includeGenealogies: z.boolean().default(false),
      endsAt: z.string().datetime().nullable().default(null),
    })
    .default({}),
});

const generateBody = z.object({ seed: z.number().int().min(0).max(2 ** 31 - 1).optional() });

const patchBody = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  teamCount: z.number().int().min(2).max(12).optional(),
  settings: z
    .object({
      nodeCount: z.number().int().min(200).max(600).optional(),
      cityGap: z.number().int().min(2).max(4).optional(),
      equidistantStarts: z.boolean().optional(),
      maxStartDistanceDiff: z.number().int().min(0).max(6).optional(),
      includeGenealogies: z.boolean().optional(),
      endsAt: z.string().datetime().nullable().optional(),
      /** Продвинутые настройки: правила, которые раньше были константами (решение владельца 18.09). */
      rules: rulesPatchSchema.optional(),
    })
    .optional(),
});

/** Настоящий часовой пояс IANA: такой, который умеет форматировать Intl. */
function validTimeZone(tz: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

async function loadGameForAdmin(request: FastifyRequest, reply: FastifyReply, gameId: string) {
  const game = await prisma.game.findUnique({ where: { id: gameId }, include: { admins: true } });
  // Завершённая игра, удалённая администратором, для администраторов не существует (участникам она открыта как прежде).
  if (game?.deletedAt) { await reply.code(404).send({ error: "not_found", message: err(request, "Игра удалена") }); return null; }
  if (!game) { await reply.code(404).send({ error: "not_found", message: err(request, "Игра не найдена") }); return null; }
  const isAdmin = adminOrObserver(request, game.admins);
  if (!isAdmin) { await reply.code(403).send({ error: "forbidden", message: err(request, "Вы не администратор этой игры") }); return null; }
  return game;
}

/** Положение команд — один готовый ответ на партию (services/views.ts), сбрасывается взятиями, испытаниями и составом. */
// Принятое дело меняет «Принятых дел» и «Открытых перекрёстков», поэтому в списке есть и события дел (ревизия, этап 2).
const standingsView = defineView("standings", { scope: "game", events: ["cities", "battles", "teams", "map", "quarry", "tasks", "submissions"], compute: async (gameId) => ({ rows: await standings(gameId), leaderTeamId: (await leader(gameId))?.teamId ?? null }) });

export async function gameRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("preHandler", requireUser);

  app.get("/api/games", async (request) => {
    const games = await prisma.game.findMany({
      where: { admins: { some: { userId: request.user!.id } }, deletedAt: null },
      orderBy: { createdAt: "desc" },
      select: { id: true, name: true, status: true, teamCount: true, mapSeed: true, createdAt: true, createdById: true },
    });
    return { games };
  });

  /**
   * Все игры платформы для администратора платформы (решение владельца 14.10): список с активностью, чтобы
   * заходить в любую игру наблюдателем. Активность — записи журнала и сдачи дел за 7 дней; сверху самые живые.
   */
  app.get("/api/admin/games", async (request, reply) => {
    if (request.user!.platformRole !== "SUPERADMIN") return reply.code(403).send({ error: "forbidden", message: err(request, "Только для администратора платформы") });
    const week = new Date(Date.now() - 7 * 86_400_000), day = new Date(Date.now() - 86_400_000);
    const [games, members, journalAll, journalWeek, pending, submittedWeek] = await Promise.all([
      prisma.game.findMany({ where: { deletedAt: null }, orderBy: { createdAt: "desc" }, select: { id: true, name: true, status: true, teamCount: true, mapSeed: true, createdAt: true, startedAt: true, finishedAt: true, settings: true, _count: { select: { teams: true, admins: true } } } }),
      prisma.membership.findMany({ select: { team: { select: { gameId: true } }, user: { select: { lastSeenAt: true } } } }),
      prisma.journal.groupBy({ by: ["gameId"], _max: { createdAt: true } }),
      prisma.journal.groupBy({ by: ["gameId"], where: { createdAt: { gte: week } }, _count: { _all: true } }),
      prisma.teamEdgeTask.groupBy({ by: ["gameId"], where: { status: "SUBMITTED" }, _count: { _all: true } }),
      prisma.teamEdgeTask.groupBy({ by: ["gameId"], where: { submittedAt: { gte: week } }, _count: { _all: true } }),
    ]);
    const byGame = <T,>(rows: Array<{ gameId: string } & T>) => new Map(rows.map((r) => [r.gameId, r]));
    const lastAt = byGame(journalAll), weekN = byGame(journalWeek), pendingN = byGame(pending), subN = byGame(submittedWeek);
    const players = new Map<string, { total: number; day: number; week: number }>();
    for (const m of members) {
      const p = players.get(m.team.gameId) ?? { total: 0, day: 0, week: 0 };
      p.total++;
      const seen = m.user.lastSeenAt?.getTime() ?? 0;
      if (seen >= day.getTime()) p.day++;
      if (seen >= week.getTime()) p.week++;
      players.set(m.team.gameId, p);
    }
    const rows = games.map((g) => {
      const p = players.get(g.id) ?? { total: 0, day: 0, week: 0 };
      const activity = (weekN.get(g.id)?._count._all ?? 0) + (subN.get(g.id)?._count._all ?? 0);
      return {
        id: g.id, name: g.name, status: g.status, timeZone: rulesOf(g.settings).timeZone, teamCount: g.teamCount, teams: g._count.teams, admins: g._count.admins, mapReady: g.mapSeed != null,
        createdAt: g.createdAt, startedAt: g.startedAt, finishedAt: g.finishedAt,
        players: p.total, playersDay: p.day, playersWeek: p.week,
        activity, pending: pendingN.get(g.id)?._count._all ?? 0, lastActivityAt: lastAt.get(g.id)?._max.createdAt ?? null,
      };
    });
    rows.sort((a, b) => b.activity - a.activity || (b.lastActivityAt?.getTime() ?? 0) - (a.lastActivityAt?.getTime() ?? 0) || b.createdAt.getTime() - a.createdAt.getTime());
    return { games: rows };
  });

  app.post("/api/games", async (request, reply) => {
    const body = createBody.parse(request.body);
    const game = await prisma.game.create({
      data: {
        name: body.name,
        teamCount: body.teamCount,
        // Пояс игры — пояс создателя, если браузер прислал настоящий (IANA) и его знает Node; иначе прежний по умолчанию.
        settings: { ...body.settings, ...(body.timeZone && validTimeZone(body.timeZone) ? { rules: { timeZone: body.timeZone } } : {}) },
        createdBy: { connect: { id: request.user!.id } },
        admins: { create: { userId: request.user!.id } },
      },
    });
    return reply.code(201).send({ game });
  });

  /** Удалить игру: только создатель или администратор платформы, только черновик или завершённую (решение владельца). */
  app.delete("/api/games/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await loadGameForAdmin(request, reply, id);
    if (!game) return;
    if (game.createdById !== request.user!.id && request.user!.platformRole !== "SUPERADMIN") return reply.code(403).send({ error: "forbidden", message: err(request, "Удалить игру может только её создатель") });
    if (game.status === "ACTIVE") return reply.code(409).send({ error: "conflict", message: err(request, "Идущую игру удалить нельзя: сначала завершите её") });
    // Завершённая игра — история участников: летопись, награды, города (решение владельца 03.11: «если админ удаляет
    // завершённую игру, у участников она остаётся»). Удаляется только для администраторов; черновик стирается целиком.
    if (game.status === "FINISHED") { await prisma.game.update({ where: { id }, data: { deletedAt: new Date() } }); markGameClosed(id); }
    else await prisma.game.delete({ where: { id } });
    return reply.code(204).send();
  });

  /** Настройки игры можно менять только до старта. Если меняется число команд — карту надо перегенерировать. */
  // Под замком игры: вход в празднование победы (services/game.ts) тоже переписывает настройки — срок партии.
  app.patch("/api/games/:id", locked((r) => "game:" + (r.params as { id: string }).id, async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await loadGameForAdmin(request, reply, id);
    if (!game) return;
    const body = patchBody.parse(request.body);
    if (game.status !== "DRAFT") {
      // После старта меняются только срок окончания игры и правила (продвинутые настройки).
      const other = body.name !== undefined || body.teamCount !== undefined || Object.keys(body.settings ?? {}).some((k) => !["endsAt", "rules"].includes(k));
      if (other || game.status !== "ACTIVE") return reply.code(409).send({ error: "conflict", message: err(request, "Игра уже начата: после старта можно менять только срок окончания и правила") });
    }
    if (body.teamCount !== undefined) {
      const teams = await prisma.team.count({ where: { gameId: id } });
      if (teams > body.teamCount) return reply.code(409).send({ error: "conflict", message: err(request, "Команд уже создано: {n}. Сначала удалите лишние", { n: teams }) });
    }
    const prev = (game.settings ?? {}) as Record<string, unknown>;
    const { rules: rulesPatch, ...rest } = body.settings ?? {};
    // Пишутся только присланные ключи, поверх настроек в базе (services/gameSettings.ts): копия, прочитанная в начале
    // запроса, не затирает чужих ключей. Правила (rules) пишет только этот маршрут — под замком игры, из свежего чтения.
    const [, updated] = await prisma.$transaction([
      setSettings(id, { ...rest, ...(rulesPatch ? { rules: { ...rulesOf(prev), ...rulesPatch } } : {}) }),
      prisma.game.update({ where: { id }, data: { name: body.name, teamCount: body.teamCount } }),
    ]);
    publish(id, { type: "game" });
    return { game: updated };
  }));

  app.get("/api/games/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await loadGameForAdmin(request, reply, id);
    if (!game) return;
    const [hexes, nodes, edges] = await Promise.all([
      prisma.mapHex.findMany({ where: { gameId: id }, select: { q: true, r: true, terrain: true, rotation: true, island: true } }),
      prisma.mapNode.findMany({ where: { gameId: id }, select: { key: true, corner: true, q: true, r: true, kind: true, bookCode: true, cityType: true, teamIndex: true, island: true, coastal: true } }),
      prisma.mapEdge.findMany({ where: { gameId: id }, select: { aKey: true, bKey: true } }),
    ]);
    const { admins, ...rest } = game;
    // observer — наблюдатель: администратор платформы, не администратор игры (только чтение).
    return { game: { ...rest, settings: { ...(rest.settings as Record<string, unknown>), rules: rulesOf(rest.settings) } }, hexes, nodes, edges, observer: isObserver(request, admins), victory: victoryOf(game) };
  });

  /** Генерация (или перегенерация) карты. Пока игра в статусе DRAFT — можно сколько угодно раз. */
  app.post("/api/games/:id/generate", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await loadGameForAdmin(request, reply, id);
    if (!game) return;
    if (game.status !== "DRAFT") return reply.code(409).send({ error: "conflict", message: err(request, "Игра уже начата: карту менять нельзя") });
    const body = generateBody.parse(request.body ?? {});
    const settings = (game.settings ?? {}) as { nodeCount?: number; cityGap?: number; equidistantStarts?: boolean; maxStartDistanceDiff?: number };
    const seed = body.seed ?? Math.floor(Math.random() * 2 ** 31);

    let map;
    try {
      map = generateMap({ seed, teamCount: game.teamCount, nodeCount: effectiveNodeCount(settings), minCityGap: settings.cityGap ?? 2, equidistantStarts: settings.equidistantStarts, maxStartDistanceDiff: settings.maxStartDistanceDiff });
    } catch (e) {
      if (e instanceof MapGenError) return reply.code(422).send({ error: "mapgen", message: e.message });
      throw e;
    }

    await prisma.$transaction([
      prisma.mapEdge.deleteMany({ where: { gameId: id } }),
      prisma.mapNode.deleteMany({ where: { gameId: id } }),
      prisma.mapHex.deleteMany({ where: { gameId: id } }),
      prisma.mapHex.createMany({ data: map.hexes.map((h) => ({ gameId: id, q: h.q, r: h.r, terrain: h.terrain, rotation: h.rotation, island: h.island })) }),
      prisma.mapNode.createMany({
        data: map.nodes.map((n) => ({
          gameId: id, key: n.id, corner: n.corner, q: n.q, r: n.r,
          kind: n.kind === "city" ? "CITY" : n.kind === "start" ? "START" : "EMPTY",
          bookCode: n.bookCode ?? null, cityType: n.cityType ?? null, teamIndex: n.teamIndex ?? null,
          island: n.island, coastal: n.coastal,
        })),
      }),
      prisma.mapEdge.createMany({ data: map.edges.map((e) => ({ gameId: id, aKey: e.a, bKey: e.b })) }),
      // Сводка карты хранится в настройках, чтобы шаг «Карта» показывал её и после перезагрузки страницы.
      prisma.game.update({ where: { id }, data: { mapSeed: seed } }),
      setSettings(id, { mapStats: { startDistances: map.stats.startDistances, minCityGap: map.stats.minCityGap, avgCityGap: map.stats.avgCityGap } }),
    ]);
    dropStaticMap(id);
    publish(id, { type: "map" });
    return { seed, stats: map.stats };
  });

  /** Готовность к старту: что ещё не сделано. */
  /** Итоги: положение команд (города, столицы), победитель. Видят админы и участники. */
  app.get("/api/games/:id/standings", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await prisma.game.findUnique({ where: { id }, select: { status: true, finishedAt: true, winnerTeamId: true, finishReason: true, settings: true, victoryAt: true, victoryTeamId: true, admins: { select: { userId: true } }, teams: { select: { members: { select: { userId: true } } } } } });
    if (!game) return reply.code(404).send({ error: "not_found", message: err(request, "Игра не найдена") });
    const uid = request.user!.id;
    const allowed = adminOrObserver(request, game.admins) || game.teams.some((t) => t.members.some((m) => m.userId === uid));
    if (!allowed) return reply.code(403).send({ error: "forbidden", message: err(request, "Нет доступа") });
    const isAdmin = adminOrObserver(request, game.admins);
    // Во время игры команды видят только взятые города: «города на пути» — разведданные (решение владельца 18.09).
    const table = await standingsView(id, "");
    const rows = table.rows.map((r) => (isAdmin || game.status === "FINISHED" ? r : { ...r, citiesOnPath: [] }));
    return { status: game.status, finishedAt: game.finishedAt, winnerTeamId: game.winnerTeamId, finishReason: game.finishReason, endsAt: (game.settings as { endsAt?: string | null }).endsAt ?? null, standings: rows, leaderTeamId: game.status === "ACTIVE" ? table.leaderTeamId : null, victory: victoryOf(game) };
  });

  /** Админ завершает игру вручную: победитель — команда с наибольшим числом городов, если не указан явно. */
  app.post("/api/games/:id/finish", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await loadGameForAdmin(request, reply, id);
    if (!game) return;
    if (game.status !== "ACTIVE") return reply.code(409).send({ error: "conflict", message: err(request, "Игра не идёт") });
    const body = z.object({ winnerTeamId: z.string().nullable().optional() }).parse(request.body ?? {});
    // В празднование победы (решение владельца 26.11) победитель по умолчанию — команда, взявшая последнюю столицу.
    const winner = body.winnerTeamId === undefined ? victoryOf(game)?.teamId ?? (await leader(id))?.teamId ?? null : body.winnerTeamId;
    await finishGame(id, "manual", winner);
    return { ok: true, winnerTeamId: winner };
  });

  /** Администраторы игры: список, добавить по никнейму или почте, убрать (создателя убрать нельзя). */
  app.get("/api/games/:id/admins", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await loadGameForAdmin(request, reply, id);
    if (!game) return;
    const admins = await prisma.gameAdmin.findMany({ where: { gameId: id }, select: { user: { select: { id: true, nickname: true, displayName: true, email: true, avatarId: true } } } });
    return { admins: admins.map((a) => ({ ...a.user, email: a.user.email ? a.user.email.replace(/^(.).*(@.*)$/, "$1…$2") : null, creator: a.user.id === game.createdById })) };
  });

  app.post("/api/games/:id/admins", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await loadGameForAdmin(request, reply, id);
    if (!game) return;
    const body = z.object({ login: z.string().trim().min(3).max(120) }).parse(request.body);
    const user = await prisma.user.findFirst({ where: { OR: [{ nickname: { equals: body.login, mode: "insensitive" } }, { email: { equals: body.login, mode: "insensitive" } }] } });
    if (!user) return reply.code(404).send({ error: "not_found", message: err(request, "Пользователь с таким никнеймом или почтой не найден: сначала он должен зарегистрироваться") });
    const already = await prisma.gameAdmin.findUnique({ where: { gameId_userId: { gameId: id, userId: user.id } } });
    if (already) return reply.code(409).send({ error: "conflict", message: err(request, "Этот пользователь уже администратор игры") });
    await prisma.gameAdmin.create({ data: { gameId: id, userId: user.id } });
    publish(id, { type: "game" });
    return reply.code(201).send({ ok: true, nickname: user.nickname });
  });

  /** Ссылка-приглашение администратора (решение владельца 23.09): 14 дней, до 5 человек; принимается на /join/:token. */
  app.post("/api/games/:id/admin-invites", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await loadGameForAdmin(request, reply, id);
    if (!game) return;
    const invite = await prisma.invite.create({ data: { id: randomBytes(18).toString("base64url"), gameId: id, admin: true, usesLeft: 5, expiresAt: new Date(Date.now() + 14 * 86400_000) } });
    return reply.code(201).send({ invite: { token: invite.id, usesLeft: invite.usesLeft, expiresAt: invite.expiresAt, path: `/join/${invite.id}` } });
  });

  app.delete("/api/games/:id/admins/:userId", async (request, reply) => {
    const { id, userId } = request.params as { id: string; userId: string };
    const game = await loadGameForAdmin(request, reply, id);
    if (!game) return;
    if (userId === game.createdById) return reply.code(409).send({ error: "conflict", message: err(request, "Создателя игры убрать нельзя") });
    await prisma.gameAdmin.deleteMany({ where: { gameId: id, userId } });
    publish(id, { type: "game" });
    return { ok: true };
  });

  app.get("/api/games/:id/readiness", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await loadGameForAdmin(request, reply, id);
    if (!game) return;
    const [starts, teams, deeds, recipients] = await Promise.all([
      prisma.mapNode.count({ where: { gameId: id, kind: "START" } }),
      prisma.team.findMany({ where: { gameId: id }, include: { _count: { select: { members: true } }, members: { select: { role: true, gameRole: true } } } }),
      prisma.deed.count({ where: { gameId: id } }),
      prisma.recipient.count({ where: { gameId: id } }),
    ]);
    // Игра сама раздаёт конверты адресатам поровну (как при печати ярлыков): без адресата остаются города только когда адресатов нет.
    if (recipients > 0) await assignRecipients(id);
    const noRecipient = await prisma.mapNode.count({ where: { gameId: id, kind: "CITY", recipientId: null } });
    const settings = (game.settings ?? {}) as { nodeCount?: number; labelsPrintedAt?: string };
    const recommended = recommendedDeedCount(effectiveNodeCount(settings));
    // Тексты — шаблоны с подстановками: клиент переводит их по ключу (см. i18n), `problems`/`warnings` — готовые русские строки.
    type Item = { key: string; vars?: Record<string, string | number> };
    const problemItems: Item[] = [];
    if (starts === 0) problemItems.push({ key: "Карта не сгенерирована — сгенерируйте карту" });
    else if (starts !== game.teamCount) problemItems.push({ key: "На карте {a} стартов, а команд по настройкам {b} — перегенерируйте карту", vars: { a: starts, b: game.teamCount } });
    if (teams.length < game.teamCount) problemItems.push({ key: "Команд создано {a} из {b} — добавьте команды или уменьшите их число в настройках", vars: { a: teams.length, b: game.teamCount } });
    const empty = teams.filter((t) => t._count.members === 0).map((t) => t.name);
    if (empty.length) problemItems.push({ key: "Команды без участников: {names} — пригласите игроков или удалите эти команды", vars: { names: empty.join(", ") } });
    // Чек-лист старта (решение владельца 3.18): капитан в каждой команде, не меньше двух участников, адресат у каждого конверта — без этого старт закрыт;
    // ещё не скачанные ярлыки — предупреждение.
    const noCaptain = teams.filter((t) => t._count.members > 0 && !t.members.some((m) => m.role === "CAPTAIN")).map((t) => t.name);
    if (noCaptain.length) problemItems.push({ key: "Команды без капитана: {names} — назначьте капитана в блоке «Команды»", vars: { names: noCaptain.join(", ") } });
    // Все игроки с ролями (решение владельца 23.09): капитан и заместитель — уже роли, остальным капитан раздаёт игровые роли в составе.
    const noRole = teams.map((t) => ({ name: t.name, n: t.members.filter((m) => m.role === "MEMBER" && m.gameRole === "NONE").length })).filter((t) => t.n > 0);
    if (noRole.length) problemItems.push({ key: "Участники без роли: {names} — капитан раздаёт роли в составе команды, без ролей старт закрыт", vars: { names: noRole.map((t) => `${t.name} (${t.n})`).join(", ") } });
    const small = teams.filter((t) => t._count.members === 1).map((t) => t.name);
    if (small.length) problemItems.push({ key: "В командах по одному участнику: {names} — нужно не меньше двух, пригласите ещё людей", vars: { names: small.join(", ") } });
    if (noRecipient > 0) problemItems.push({ key: "Городов без адресата конверта: {n} — добавьте семьи в блоке «Конверты»: без адресата шифр некому назвать", vars: { n: noRecipient } });
    const warningItems: Item[] = [];
    if (!settings.labelsPrintedAt) warningItems.push({ key: "Ярлыки конвертов ещё не скачаны — откройте «Ярлыки» и нажмите «Скачать PDF», чтобы раздать конверты адресатам" });
    if (deeds < recommended) warningItems.push({ key: "В списке {a} дел, а нужно не меньше {b}, иначе дела будут повторяться — добавьте дела", vars: { a: deeds, b: recommended } });
    if (deeds === 0) problemItems.push({ key: "Список дел пуст — добавьте дела" });
    const fill = (i: Item) => i.key.replace(/\{(\w+)\}/g, (m, k: string) => (i.vars && k in i.vars ? String(i.vars[k]) : m));
    return { canStart: problemItems.length === 0, problems: problemItems.map(fill), warnings: warningItems.map(fill), problemItems, warningItems };
  });

  /** Старт игры: карта фиксируется, командам назначаются стартовые точки, статус ACTIVE. */
  app.post("/api/games/:id/start", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await loadGameForAdmin(request, reply, id);
    if (!game) return;
    if (game.status !== "DRAFT") return reply.code(409).send({ error: "conflict", message: err(request, "Игра уже начата") });
    const readiness = await app.inject({ method: "GET", url: `/api/games/${id}/readiness`, headers: { cookie: request.headers.cookie ?? "" } });
    const r = readiness.json() as { canStart: boolean; problems: string[] };
    if (!r.canStart) return reply.code(409).send({ error: "not_ready", message: r.problems.join("; ") });
    const [starts, teams] = await Promise.all([
      prisma.mapNode.findMany({ where: { gameId: id, kind: "START" }, orderBy: { teamIndex: "asc" } }),
      prisma.team.findMany({ where: { gameId: id }, orderBy: { index: "asc" } }),
    ]);
    // Ключи конвертов и шифры городов: только дописываются там, где их ещё нет. До 29.09 старт генерировал их заново
    // и обесценивал ярлыки, напечатанные до старта (инцидент в игре владельца 29.09): напечатанное меняться не должно.
    await ensureCityCodes(id);
    await prisma.$transaction([
      ...teams.map((t, i) => prisma.team.update({ where: { id: t.id }, data: { startNodeKey: starts[i]?.key ?? null } })),
      prisma.game.update({ where: { id }, data: { status: "ACTIVE", startedAt: new Date() } }),
    ]);
    for (const t of teams) await ensureFrontier(id, t.id);
    publish(id, { type: "game" });
    return { ok: true, startedAt: new Date() };
  });
}
