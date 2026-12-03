import { randomBytes } from "node:crypto";
import { gameMembership, pickMembership } from "../services/membership.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { prisma } from "../db.js";
import { deedLimitsFor } from "../services/teamMap.js";
import { publish } from "../services/events.js";
import { requireUser } from "../auth.js";
import { err, fmtDay, msg } from "../services/i18n.js";
import { notifyTeam, notifyUser } from "../services/notify.js";
import { ensureFrontier, penalizeTeam } from "../services/teamMap.js";
import { days, rulesOf } from "../services/rules.js";
import { journal, nick, ROLE_RU } from "../services/journal.js";
import { adminOrObserver } from "../services/access.js";
import { defineView } from "../services/views.js";
import { refuseClosedGame } from "../services/gameOpen.js";

export const TEAM_COLORS = ["#A9553A", "#4F7C99", "#7D8B4E", "#8E5A9E", "#C48A3F", "#3B6E6E", "#B5473F", "#5C6E91", "#8A7A2E", "#6E4B8E", "#2F7F6F", "#9C5A2E"];

const renameTeamBody = z.object({ name: z.string().trim().min(2).max(40) });
const createTeamBody = z.object({
  name: z.string().trim().min(2).max(40),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
});
const inviteBody = z.object({ role: z.enum(["CAPTAIN", "MEMBER"]).default("MEMBER"), uses: z.number().int().min(1).max(100).default(20), days: z.number().int().min(1).max(60).default(14) });
const GAME_ROLES = ["NONE", "SCOUT", "PROPHET", "AMBASSADOR", "CHRONICLER", "HELMSMAN", "WARRIOR"] as const;
const memberPatch = z.object({ role: z.enum(["CAPTAIN", "DEPUTY", "MEMBER"]).optional(), gameRole: z.enum(GAME_ROLES).optional() });

async function requireGameAdmin(request: FastifyRequest, reply: FastifyReply, gameId: string) {
  const game = await prisma.game.findUnique({ where: { id: gameId }, include: { admins: { select: { userId: true } } } });
  if (!game) { await reply.code(404).send({ error: "not_found", message: err(request, "Игра не найдена") }); return null; }
  if (!adminOrObserver(request, game.admins)) { await reply.code(403).send({ error: "forbidden", message: err(request, "Вы не администратор этой игры") }); return null; }
  return game;
}

const memberSelect = { role: true, gameRole: true, pendingRole: true, roleChangedAt: true, deedsFrozenUntil: true, deedsFrozenReason: true, joinedAt: true, user: { select: { id: true, nickname: true, displayName: true, avatarId: true } } } as const;

/** Состав: команды с участниками, лимитами дел и держащимися делами. Администратору — все команды, участнику — своя. */
async function teamsPayload(gameId: string, isAdmin: boolean, teamId: string | null) {
  const game = await prisma.game.findUniqueOrThrow({ where: { id: gameId }, select: { settings: true } });
  const teams = await prisma.team.findMany({
    where: isAdmin ? { gameId } : { id: teamId ?? "" },
    orderBy: { index: "asc" },
    include: { members: { select: memberSelect, orderBy: { joinedAt: "asc" } } },
  });
  const rules = rulesOf(game.settings);
  // Лимит дел в сутки у каждого участника виден всей команде: таймер до следующего дела (решение владельца 04.10).
  const userIds = teams.flatMap((t) => t.members.map((m) => m.user.id));
  const limits = await deedLimitsFor(gameId, rules.maxDeedsPerDay, userIds);
  // Дела, которые участник сейчас держит: взятые, сданные на проверку, возвращённые. Видит администратор и вся команда
  // по нажатию на значок лимита (решение владельца 05.10: раньше команда видела только таймер).
  const active = new Map<string, Array<{ id: string; title: string; status: string; takenAt: Date | null; submittedAt: Date | null; fromKey: string; toKey: string }>>();
  const rows = await prisma.teamEdgeTask.findMany({ where: { gameId, takenById: { in: userIds }, status: { in: ["TAKEN", "SUBMITTED", "REJECTED"] } }, select: { id: true, takenById: true, status: true, takenAt: true, submittedAt: true, fromKey: true, toKey: true, deed: { select: { title: true } } }, orderBy: { takenAt: "asc" } });
  for (const r of rows) if (r.takenById) active.set(r.takenById, [...(active.get(r.takenById) ?? []), { id: r.id, title: r.deed.title, status: r.status, takenAt: r.takenAt, submittedAt: r.submittedAt, fromKey: r.fromKey, toKey: r.toKey }]);
  // Лимит смены роли — на каждого участника (решение владельца 19.10): у каждого своя дата, когда его роль можно сменить снова.
  const availableAt = (at: Date | null) => (at && rules.roleChangeDays > 0 ? new Date(at.getTime() + days(rules.roleChangeDays)) : null);
  // Участник выбывшей команды, вступивший в другую (решение владельца 10.11): администратор видит, за кого он теперь играет.
  const playsFor = new Map<string, string>();
  for (const t of teams) if (t.status !== "defeated") for (const m of t.members) playsFor.set(m.user.id, t.name);
  return { isAdmin, roleChangeDays: rules.roleChangeDays, teams: teams.map((t) => ({ ...t, members: t.members.map((m) => ({ ...m, playsFor: t.status === "defeated" ? playsFor.get(m.user.id) ?? null : null, deedLimit: limits.get(m.user.id) ?? null, activeDeeds: active.get(m.user.id) ?? [], roleChangeAvailableAt: availableAt(m.roleChangedAt), deedsFrozenUntil: m.deedsFrozenUntil && m.deedsFrozenUntil.getTime() > Date.now() ? m.deedsFrozenUntil : null, deedsFrozenReason: isAdmin && m.deedsFrozenUntil && m.deedsFrozenUntil.getTime() > Date.now() ? m.deedsFrozenReason : null })) })) };
}
const teamsView = defineView("teams", { scope: "team", events: ["teams", "tasks", "submissions", "quarry", "map", "cities", "battles"], compute: (gameId, teamId) => teamsPayload(gameId, false, teamId) });

export async function teamRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("preHandler", requireUser);

  /** Команды игры. Админ видит все с участниками; участник — только свою. */
  app.get("/api/games/:id/teams", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await prisma.game.findUnique({ where: { id }, select: { admins: { select: { userId: true } } } });
    if (!game) return reply.code(404).send({ error: "not_found", message: err(request, "Игра не найдена") });
    const isAdmin = adminOrObserver(request, game.admins);
    if (isAdmin) return teamsPayload(id, true, null);
    // Участник видит только свою команду: ответ готовый, считается один раз после изменения (services/views.ts).
    const m = await gameMembership(request.user!.id, id);
    if (!m) return reply.code(403).send({ error: "forbidden", message: err(request, "Вы не состоите в этой игре") });
    return teamsView(id, m.teamId);
  });

  app.post("/api/games/:id/teams", async (request, reply) => {
    const { id } = request.params as { id: string };
    const game = await requireGameAdmin(request, reply, id);
    if (!game) return;
    const body = createTeamBody.parse(request.body);
    const count = await prisma.team.count({ where: { gameId: id } });
    if (count >= game.teamCount) return reply.code(409).send({ error: "conflict", message: err(request, "Все команды уже созданы: по настройкам их {n}", { n: game.teamCount }) });
    const dup = await prisma.team.findFirst({ where: { gameId: id, name: { equals: body.name, mode: "insensitive" } } });
    if (dup) return reply.code(409).send({ error: "conflict", message: err(request, "Команда с таким названием уже есть") });
    const team = await prisma.team.create({
      data: { gameId: id, index: count, name: body.name, color: body.color ?? TEAM_COLORS[count % TEAM_COLORS.length]! },
      include: { members: { select: memberSelect } },
    });
    publish(id, { type: "teams" });
    return reply.code(201).send({ team });
  });

  /** Переименование команды администратором (решение владельца 22.09): в любом статусе игры, название уникально в игре. */
  app.patch("/api/games/:id/teams/:teamId", async (request, reply) => {
    const { id, teamId } = request.params as { id: string; teamId: string };
    const game = await requireGameAdmin(request, reply, id);
    if (!game) return;
    const body = renameTeamBody.parse(request.body);
    const team = await prisma.team.findFirst({ where: { id: teamId, gameId: id } });
    if (!team) return reply.code(404).send({ error: "not_found", message: err(request, "Команда не найдена") });
    const dup = await prisma.team.findFirst({ where: { gameId: id, id: { not: teamId }, name: { equals: body.name, mode: "insensitive" } } });
    if (dup) return reply.code(409).send({ error: "conflict", message: err(request, "Команда с таким названием уже есть") });
    const updated = await prisma.team.update({ where: { id: teamId }, data: { name: body.name }, include: { members: { select: memberSelect } } });
    publish(id, { type: "teams" });
    return { team: updated };
  });

  app.delete("/api/games/:id/teams/:teamId", async (request, reply) => {
    const { id, teamId } = request.params as { id: string; teamId: string };
    const game = await requireGameAdmin(request, reply, id);
    if (!game) return;
    if (game.status !== "DRAFT") return reply.code(409).send({ error: "conflict", message: err(request, "Игра уже начата: команды удалять нельзя") });
    const team = await prisma.team.findFirst({ where: { id: teamId, gameId: id } });
    if (!team) return reply.code(404).send({ error: "not_found", message: err(request, "Команда не найдена") });
    await prisma.team.delete({ where: { id: teamId } });
    // Переиндексация, чтобы индексы команд снова шли подряд (индекс = стартовая точка на карте).
    const rest = await prisma.team.findMany({ where: { gameId: id }, orderBy: { index: "asc" } });
    await prisma.$transaction(rest.map((t, i) => prisma.team.update({ where: { id: t.id }, data: { index: i } })));
    publish(id, { type: "teams" });
    return { ok: true };
  });

  /**
   * Ссылка-приглашение в команду. Ссылку для капитана выдаёт администратор игры; ссылку для участников — администратор
   * или капитан этой команды (решение владельца 22.09: капитан сам набирает команду).
   */
  app.post("/api/games/:id/teams/:teamId/invites", async (request, reply) => {
    const { id, teamId } = request.params as { id: string; teamId: string };
    const body = inviteBody.parse(request.body ?? {});
    const game = await prisma.game.findUnique({ where: { id }, include: { admins: { select: { userId: true } } } });
    if (!game) return reply.code(404).send({ error: "not_found", message: err(request, "Игра не найдена") });
    const isAdmin = adminOrObserver(request, game.admins);
    if (!isAdmin) {
      const me = await prisma.membership.findUnique({ where: { teamId_userId: { teamId, userId: request.user!.id } } });
      if (me?.role !== "CAPTAIN") return reply.code(403).send({ error: "forbidden", message: err(request, "Приглашать участников может администратор или капитан команды") });
      if (body.role === "CAPTAIN") return reply.code(403).send({ error: "forbidden", message: err(request, "Ссылку для капитана выдаёт администратор игры") });
    }
    const team = await prisma.team.findFirst({ where: { id: teamId, gameId: id } });
    if (!team) return reply.code(404).send({ error: "not_found", message: err(request, "Команда не найдена") });
    const invite = await prisma.invite.create({
      data: { id: randomBytes(18).toString("base64url"), gameId: id, teamId, role: body.role, usesLeft: body.uses, expiresAt: new Date(Date.now() + body.days * 86400_000) },
    });
    return reply.code(201).send({ invite: { token: invite.id, role: invite.role, usesLeft: invite.usesLeft, expiresAt: invite.expiresAt, path: `/join/${invite.id}` } });
  });

  /**
   * Роли: капитана назначает администратор; заместителя — капитан; игровые роли капитан ставит сам, сразу, без одобрения
   * (решение владельца 22.09; раньше запрос ждал администратора), смена — не чаще раза в неделю по правилам игры.
   * Администратор ставит роли без ограничения по сроку.
   */
  app.patch("/api/games/:id/teams/:teamId/members/:userId", async (request, reply) => {
    const { id, teamId, userId } = request.params as { id: string; teamId: string; userId: string };
    const body = memberPatch.parse(request.body);
    const membership = await prisma.membership.findUnique({ where: { teamId_userId: { teamId, userId } }, include: { team: true } });
    if (!membership || membership.team.gameId !== id) return reply.code(404).send({ error: "not_found", message: err(request, "Участник не найден") });
    const game = await prisma.game.findUnique({ where: { id }, include: { admins: { select: { userId: true } } } });
    const isAdmin = game ? adminOrObserver(request, game.admins) : false;
    const me = await prisma.membership.findUnique({ where: { teamId_userId: { teamId, userId: request.user!.id } } });
    const isCaptain = me?.role === "CAPTAIN";
    const rules = rulesOf(game?.settings);
    if (body.role === "CAPTAIN" && !isAdmin) return reply.code(403).send({ error: "forbidden", message: err(request, "Капитана назначает администратор игры") });
    if (body.role !== undefined && body.role !== "CAPTAIN" && !isAdmin && !isCaptain) return reply.code(403).send({ error: "forbidden", message: err(request, "Заместителя назначает капитан") });
    if (body.role !== undefined && body.role !== "CAPTAIN" && membership.role === "CAPTAIN" && !isAdmin) return reply.code(403).send({ error: "forbidden", message: err(request, "Снять капитана может только администратор") });
    if (body.gameRole !== undefined && !isAdmin && !isCaptain) return reply.code(403).send({ error: "forbidden", message: err(request, "Игровые роли раздаёт капитан") });
    if (body.gameRole && body.gameRole !== "NONE" && membership.role === "CAPTAIN" && body.role !== "MEMBER") {
      return reply.code(409).send({ error: "conflict", message: err(request, "У капитана уже есть роль: игровые роли получают только участники") });
    }
    if (body.role === "CAPTAIN") body.gameRole = "NONE";
    if (body.role === "DEPUTY") await prisma.membership.updateMany({ where: { teamId, role: "DEPUTY" }, data: { role: "MEMBER" } }); // один заместитель
    // Недельный лимит — только на смену уже выданной роли (решение владельца 23.09): раздать роли участникам без роли капитан может в любой момент.
    // До старта игры лимита нет вовсе: капитан перебирает роли сколько угодно (решение владельца 23.09).
    const started = game?.status === "ACTIVE";
    const isChange = started && body.gameRole !== undefined && membership.gameRole !== "NONE" && body.gameRole !== membership.gameRole;
    // Лимит считается по участнику, а не по команде (решение владельца 19.10): смена роли одному не мешает сменить роль другому.
    if (isChange && !isAdmin && membership.roleChangedAt && rules.roleChangeDays > 0 && Date.now() - membership.roleChangedAt.getTime() < days(rules.roleChangeDays)) {
      return reply.code(429).send({ error: "cooldown", message: err(request, "Роль этого участника меняется не чаще раза в {n} дн.; следующая смена — {date}", { n: rules.roleChangeDays, date: new Date(membership.roleChangedAt.getTime() + days(rules.roleChangeDays)).toLocaleDateString("ru-RU", { timeZone: rules.timeZone }) }) });
    }
    // Одну роль могут носить несколько участников (решение владельца 23.09: все игроки с ролями, команды бывают больше набора ролей).
    // Отметка смены ставится только при настоящей выдаче или смене роли (жалоба капитана 01.11: повторный выбор той же
    // роли или снятие роли сдвигали недельный срок, и «следующая смена» уезжала вперёд).
    const stamp = started && body.gameRole !== undefined && body.gameRole !== "NONE" && body.gameRole !== membership.gameRole;
    const updated = await prisma.membership.update({ where: { teamId_userId: { teamId, userId } }, data: { ...body, ...(body.gameRole !== undefined ? { pendingRole: null, ...(stamp ? { roleChangedAt: new Date() } : {}) } : {}) }, select: memberSelect });
    if (body.gameRole !== undefined) {
      if (body.gameRole !== "NONE") journal(id, "role_changed", { teamId, userId, vars: { user: await nick(userId), role: ROLE_RU[body.gameRole] ?? body.gameRole } });
    }
    publish(id, { type: "teams", teamId });
    return { member: updated };
  });

  /** Администратор переводит участника в другую команду (по спискам молодёжного совета; выбывшие команды — так же). */
  /**
   * Заморозка взятия дел участнику (решение владельца 21.10): администратор закрывает участнику взятие дел на столько
   * дней, сколько сочтёт нужным, и может открыть раньше срока. Дела на руках не трогаются — их можно сдать или отпустить.
   */
  app.post("/api/games/:id/teams/:teamId/members/:userId/freeze", async (request, reply) => {
    const { id, teamId, userId } = request.params as { id: string; teamId: string; userId: string };
    if (!(await requireGameAdmin(request, reply, id))) return;
    const body = z.object({ days: z.number().int().min(1).max(365), reason: z.string().trim().max(300).default("") }).parse(request.body);
    const membership = await prisma.membership.findUnique({ where: { teamId_userId: { teamId, userId } }, include: { team: { select: { gameId: true } } } });
    if (!membership || membership.team.gameId !== id) return reply.code(404).send({ error: "not_found", message: err(request, "Участник не найден") });
    const until = new Date(Date.now() + days(body.days));
    await prisma.membership.update({ where: { teamId_userId: { teamId, userId } }, data: { deedsFrozenUntil: until, deedsFrozenReason: body.reason || null } });
    publish(id, { type: "teams" });
    // Уведомление участнику: штраф, срок и причина, если администратор её написал (решение владельца 21.10).
    notifyUser(id, userId, "штраф: взятие дел закрыто", (locale) => msg(locale, "Вы оштрафованы: взятие новых дел закрыто на {n} дн., до {date}.{reason} Дела на руках можно сдать или отпустить.", { n: body.days, date: fmtDay(until, locale), reason: body.reason ? " " + msg(locale, "Причина: {reason}", { reason: body.reason }) : "" }));
    journal(id, "deeds_frozen", { personal: true, userId, teamId, vars: { n: body.days, date: until.toLocaleDateString("ru-RU"), reason: body.reason ? ": {why}" : "", why: body.reason } });
    return { until };
  });
  app.delete("/api/games/:id/teams/:teamId/members/:userId/freeze", async (request, reply) => {
    const { id, teamId, userId } = request.params as { id: string; teamId: string; userId: string };
    if (!(await requireGameAdmin(request, reply, id))) return;
    const membership = await prisma.membership.findUnique({ where: { teamId_userId: { teamId, userId } }, include: { team: { select: { gameId: true } } } });
    if (!membership || membership.team.gameId !== id) return reply.code(404).send({ error: "not_found", message: err(request, "Участник не найден") });
    await prisma.membership.update({ where: { teamId_userId: { teamId, userId } }, data: { deedsFrozenUntil: null, deedsFrozenReason: null } });
    publish(id, { type: "teams" });
    if (membership.deedsFrozenUntil && membership.deedsFrozenUntil.getTime() > Date.now()) {
      notifyUser(id, userId, "взятие дел открыто", (locale) => msg(locale, "Администратор снова открыл вам взятие дел."));
      journal(id, "deeds_unfrozen", { personal: true, userId, teamId });
    }
    return { ok: true };
  });

  app.post("/api/games/:id/teams/:teamId/members/:userId/move", async (request, reply) => {
    const { id, teamId, userId } = request.params as { id: string; teamId: string; userId: string };
    const game = await requireGameAdmin(request, reply, id);
    if (!game) return;
    const body = z.object({ toTeamId: z.string().min(1) }).parse(request.body);
    const [membership, to] = await Promise.all([
      prisma.membership.findUnique({ where: { teamId_userId: { teamId, userId } }, include: { team: true } }),
      prisma.team.findFirst({ where: { id: body.toTeamId, gameId: id } }),
    ]);
    if (!membership || membership.team.gameId !== id || !to) return reply.code(404).send({ error: "not_found", message: err(request, "Участник или команда не найдены") });
    if (to.id === teamId) return reply.code(409).send({ error: "conflict", message: err(request, "Участник уже в этой команде") });
    // Участник выбывшей команды мог уже вступить в эту команду по приглашению (10.11).
    if (await prisma.membership.findUnique({ where: { teamId_userId: { teamId: to.id, userId } } })) return reply.code(409).send({ error: "conflict", message: err(request, "Участник уже в этой команде") });
    if (to.status === "defeated") return reply.code(409).send({ error: "conflict", message: err(request, "Эта команда выбыла из игры") });
    await prisma.$transaction([
      prisma.teamEdgeTask.updateMany({ where: { teamId, takenById: userId, status: "TAKEN" }, data: { status: "OPEN", takenById: null, takenAt: null } }),
      prisma.membership.delete({ where: { teamId_userId: { teamId, userId } } }),
      prisma.membership.create({ data: { teamId: to.id, userId, role: "MEMBER", gameRole: "NONE" } }),
    ]);
    if (game.status === "ACTIVE") await ensureFrontier(id, to.id);
    // Число участников команды видят все («Участников» в положении, предел ставки в испытании): событие общее.
    publish(id, { type: "teams" });
    notifyUser(id, userId, "вы переведены в команду «{team}»", "Администратор перевёл вас в команду «{team}». Откройте карту команды.", { team: to.name });
    { const who = await nick(userId); journal(id, "member_left", { teamId, vars: { user: who, team: to.name } }); journal(id, "member_joined", { teamId: to.id, vars: { user: who, team: membership.team.name } }); journal(id, "member_moved", { personal: true, userId, teamId: to.id, vars: { team: to.name } }); }
    return { ok: true };
  });

  /** Штраф администратора (телефон на собрании): игра сама аннулирует случайный концевой участок пути команды, в том числе ведущий в ещё не взятый город (его задания начинаются заново). */
  app.post("/api/games/:id/teams/:teamId/penalty", async (request, reply) => {
    const { id, teamId } = request.params as { id: string; teamId: string };
    const game = await requireGameAdmin(request, reply, id);
    if (!game) return;
    if (game.status !== "ACTIVE") return reply.code(409).send({ error: "conflict", message: err(request, "Игра не идёт") });
    const team = await prisma.team.findFirst({ where: { id: teamId, gameId: id } });
    if (!team) return reply.code(404).send({ error: "not_found", message: err(request, "Команда не найдена") });
    const res = await penalizeTeam(id, teamId, request.user!.id);
    if (res) journal(id, "penalty", { teamId });
    if (!res) return reply.code(409).send({ error: "conflict", message: err(request, "У команды нет концевых участков пути (взятые города и старт не трогаются): штраф наложить не на что") });
    return { ok: true, ...res, message: msg("ru", "Аннулирован участок {from} → {to}", { from: res.fromKey, to: res.toKey }) };
  });

  /** Штрафы команды (администратору). */
  app.get("/api/games/:id/penalties", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await requireGameAdmin(request, reply, id))) return;
    const rows = await prisma.teamPenalty.findMany({ where: { gameId: id }, orderBy: { createdAt: "desc" }, take: 100, include: { team: { select: { id: true, name: true, color: true, avatarId: true } } } });
    return { penalties: rows };
  });

  app.delete("/api/games/:id/teams/:teamId/members/:userId", async (request, reply) => {
    const { id, teamId, userId } = request.params as { id: string; teamId: string; userId: string };
    const game = await requireGameAdmin(request, reply, id);
    if (!game) return;
    await prisma.membership.deleteMany({ where: { teamId, userId, team: { gameId: id } } });
    publish(id, { type: "teams" });
    return { ok: true };
  });

  /** Информация о приглашении (для страницы /join/:token). */
  app.get("/api/invites/:token", async (request, reply) => {
    const { token } = request.params as { token: string };
    const invite = await prisma.invite.findUnique({ where: { id: token }, include: { team: { select: { id: true, name: true, color: true, avatarId: true } }, game: { select: { id: true, name: true, status: true } } } });
    if (!invite || invite.expiresAt < new Date() || invite.usesLeft <= 0) return reply.code(404).send({ error: "not_found", message: err(request, "Приглашение не найдено или истекло") });
    if (invite.admin) {
      const isAdmin = await prisma.gameAdmin.findUnique({ where: { gameId_userId: { gameId: invite.gameId, userId: request.user!.id } } });
      return { invite: { admin: true, role: invite.role, team: null, game: invite.game }, alreadyIn: null, alreadyAdmin: Boolean(isAdmin) };
    }
    // Участник выбывшей команды может вступить в другую команду той же игры (решение владельца 10.11): «уже в команде» —
    // только если он в команде, что ещё в строю, или уже в этой команде; выбывшая команда показывается отдельно.
    const mine = await prisma.membership.findMany({ where: { userId: request.user!.id, team: { gameId: invite.gameId } }, include: { team: { select: { id: true, name: true, status: true } } } });
    const blocking = mine.find((m) => m.teamId === invite.teamId) ?? mine.find((m) => m.team.status !== "defeated");
    const out = !blocking ? mine.find((m) => m.team.status === "defeated") : undefined;
    return { invite: { admin: false, role: invite.role, team: invite.team, game: invite.game }, alreadyIn: blocking ? { id: blocking.team.id, name: blocking.team.name } : null, defeatedTeam: out ? { id: out.team.id, name: out.team.name } : null };
  });

  /**
   * Принять приглашение: вступить в команду. Одна игра — одна команда в строю на человека; участник выбывшей команды
   * вступает в другую и остаётся в составе выбывшей (решение владельца 10.11), играет за новую.
   */
  app.post("/api/invites/:token/accept", async (request, reply) => {
    const { token } = request.params as { token: string };
    const invite = await prisma.invite.findUnique({ where: { id: token } });
    if (!invite || invite.expiresAt < new Date() || invite.usesLeft <= 0) return reply.code(404).send({ error: "not_found", message: err(request, "Приглашение не найдено или истекло") });
    if (invite.admin) {
      const isAdmin = await prisma.gameAdmin.findUnique({ where: { gameId_userId: { gameId: invite.gameId, userId: request.user!.id } } });
      if (isAdmin) return reply.code(409).send({ error: "conflict", message: err(request, "Вы уже администратор этой игры") });
      await prisma.$transaction([
        prisma.gameAdmin.create({ data: { gameId: invite.gameId, userId: request.user!.id } }),
        prisma.invite.update({ where: { id: token }, data: { usesLeft: { decrement: 1 } } }),
      ]);
      publish(invite.gameId, { type: "game" });
      return reply.code(201).send({ admin: true, gameId: invite.gameId });
    }
    if (!invite.teamId) return reply.code(404).send({ error: "not_found", message: err(request, "Приглашение не найдено или истекло") });
    // В завершённую игру по приглашению не вступают (решение владельца 03.12, services/gameOpen.ts); путь без id игры,
    // поэтому общий хук его не видит. Приглашение в администраторы выше — список администраторов, он открыт.
    if (await refuseClosedGame(request, reply, invite.gameId)) return;
    const mine = await prisma.membership.findMany({ where: { userId: request.user!.id, team: { gameId: invite.gameId } }, include: { team: { select: { status: true } } } });
    if (mine.some((m) => m.teamId === invite.teamId)) return reply.code(409).send({ error: "conflict", message: err(request, "Вы уже в этой команде") });
    if (mine.some((m) => m.team.status !== "defeated")) return reply.code(409).send({ error: "conflict", message: err(request, "Вы уже состоите в команде этой игры") });
    if (mine.length > 0) {
      const target = await prisma.team.findUnique({ where: { id: invite.teamId }, select: { status: true } });
      if (target?.status === "defeated") return reply.code(409).send({ error: "conflict", message: err(request, "Эта команда выбыла из игры") });
    }
    const [membership] = await prisma.$transaction([
      prisma.membership.create({ data: { teamId: invite.teamId, userId: request.user!.id, role: invite.role }, include: { team: { select: { id: true, name: true, color: true, avatarId: true, gameId: true } } } }),
      prisma.invite.update({ where: { id: token }, data: { usesLeft: { decrement: 1 } } }),
    ]);
    publish(invite.gameId, { type: "teams" });
    // Пришёл из выбывшей команды (10.11): запись в летопись новой команды; в составе выбывшей он остаётся.
    if (mine.length > 0) {
      const old = await prisma.team.findUnique({ where: { id: mine[0]!.teamId }, select: { name: true } });
      journal(invite.gameId, "member_rejoined", { teamId: invite.teamId, userId: request.user!.id, vars: { user: await nick(request.user!.id), team: old?.name ?? "" } });
      publish(invite.gameId, { type: "teams", teamId: mine[0]!.teamId });
    }
    return reply.code(201).send({ admin: false, team: membership.team, role: membership.role });
  });

  /** Мои команды по всем играм (для главной страницы участника). */
  app.get("/api/me/teams", async (request) => {
    const all = await prisma.membership.findMany({
      where: { userId: request.user!.id },
      include: { team: { select: { id: true, name: true, color: true, avatarId: true, status: true, game: { select: { id: true, name: true, status: true } } } } },
      orderBy: { joinedAt: "desc" },
    });
    // По одной команде на игру: из выбывшей и новой (решение владельца 10.11) — та, что в строю.
    const games = new Map<string, typeof all>();
    for (const m of all) games.set(m.team.game.id, [...(games.get(m.team.game.id) ?? []), m]);
    const memberships = all.filter((m) => pickMembership(games.get(m.team.game.id)!) === m);
    return { teams: memberships.map((m) => ({ role: m.role, gameRole: m.gameRole, team: { id: m.team.id, name: m.team.name, color: m.team.color, avatarId: m.team.avatarId }, game: m.team.game })) };
  });
}
