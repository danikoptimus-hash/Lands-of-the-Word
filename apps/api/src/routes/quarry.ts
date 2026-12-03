import type { FastifyInstance } from "fastify";
import { scheduleAwards } from "../services/awards.js";
import { z } from "zod";
import { prisma } from "../db.js";
import { requireUser } from "../auth.js";
import { assertAwake } from "../services/daytime.js";
import { publish } from "../services/events.js";
import { byTask, locked } from "../services/lock.js";
import { revealNode } from "../services/teamMap.js";
import { notifyAdmins, notifyTeam } from "../services/notify.js";
import { err, msg } from "../services/i18n.js";
import { gameClosed } from "../services/gameOpen.js";
import { journal, nick } from "../services/journal.js";
import { gameRules } from "../services/battles.js";
import { isLeader, requireActiveMember, requireAdmin } from "./teamMap.js";

/**
 * Каменоломня (решение владельца 04.10): островок в море, одинаковый во всех партиях. Капитан, заместитель или летописец
 * сдаёт там общие дела команды (вся команда на спевке, собрании, стройке, молитвенной группе) — фото всей команды.
 * Администратор принимает в «Проверке», команда получает тёсаные камни (у каждого дела своё число). Один камень мостит
 * одну свободную сторону на карте: сторона открывается как пройденная, но в счёт дел не идёт (`paved`). Ограничений по
 * частоте нет (решение владельца). Ночью, как и дела, Каменоломня ждёт утра.
 */
const canWork = (m: { role: string; gameRole: string }) => isLeader(m) || m.gameRole === "CHRONICLER";
const workBody = z.object({ links: z.array(z.string().trim().url().max(500)).min(1).max(10), note: z.string().trim().max(2000).default(""), /** Кто был (решение владельца 07.10): им принятое дело идёт в зачёт. */ participants: z.array(z.string().min(1)).max(60).default([]) });
const decideBody = z.object({ approve: z.boolean(), comment: z.string().trim().max(1000).default("") });
const quarryDeedSelect = { id: true, title: true, description: true, direction: true, proofType: true, stones: true, quorumPct: true } as const;
/** Состав команды для отметки «кто был». */
async function teamMembers(teamId: string) {
  const rows = await prisma.membership.findMany({ where: { teamId }, orderBy: { joinedAt: "asc" }, select: { userId: true, user: { select: { nickname: true, displayName: true } } } });
  return rows.map((m) => ({ id: m.userId, name: m.user.displayName || m.user.nickname }));
}

/**
 * Каменоломня открывается, когда команда дошла до прибрежного города (решение владельца 04.11: «доступна только когда
 * команда достигла прибрежного города… до этого может открывать и смотреть, но должно висеть предупреждение»):
 * у команды открыт хотя бы один город с признаком coastal.
 */
async function coastReached(gameId: string, teamId: string): Promise<boolean> {
  const n = await prisma.teamNodeState.count({ where: { teamId, nodeKey: { in: (await prisma.mapNode.findMany({ where: { gameId, kind: "CITY", coastal: true }, select: { key: true } })).map((x) => x.key) } } });
  return n > 0;
}

export async function quarryRoutes(app: FastifyInstance): Promise<void> {
  // Как в остальных маршрутах: без входа — отказ 401 (раньше запрос без входа падал с ошибкой 500, ревизия 15.11).
  app.addHook("preHandler", requireUser);
  /** Каменоломня глазами команды: камни, общие дела, свои сдачи. */
  app.get("/api/games/:id/quarry", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    const [deeds, works, team, members, coast] = await Promise.all([
      prisma.deed.findMany({ where: { gameId: id, quarry: true, wreck: false, disabled: false }, select: quarryDeedSelect, orderBy: { createdAt: "asc" } }),
      prisma.quarryWork.findMany({ where: { teamId: m.team.id }, orderBy: { submittedAt: "desc" }, take: 30, include: { deed: { select: { title: true } } } }),
      prisma.team.findUniqueOrThrow({ where: { id: m.team.id }, select: { stones: true } }),
      teamMembers(m.team.id),
      coastReached(id, m.team.id),
    ]);
    const userIds = [...new Set([...works.map((w) => w.byId), ...works.flatMap((w) => w.participants)])];
    const users = await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, nickname: true, displayName: true } });
    const nameOf = new Map(users.map((u) => [u.id, u.displayName ?? u.nickname]));
    return {
      stones: team.stones,
      coastReached: coast,
      canWork: canWork(m) && !(await gameClosed(id)),
      members,
      deeds,
      works: works.map((w) => ({ id: w.id, deedId: w.deedId, title: w.deed.title, status: w.status, stones: w.stones, by: nameOf.get(w.byId) ?? "", participants: w.participants.map((u) => nameOf.get(u) ?? "").filter(Boolean), links: w.links, note: w.note, submittedAt: w.submittedAt, decidedAt: w.decidedAt, adminComment: w.adminComment })),
    };
  });

  /** Сдать общее дело: капитан, заместитель или летописец, с фото всей команды. */
  app.post("/api/games/:id/quarry/:deedId/submit", async (request, reply) => {
    const { id, deedId } = request.params as { id: string; deedId: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!canWork(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Общее дело сдаёт капитан, заместитель или летописец") });
    if (!(await assertAwake(request, reply, id))) return;
    if (!(await coastReached(id, m.team.id))) return reply.code(409).send({ error: "conflict", message: err(request, "Каменоломня откроется, когда команда дойдёт до прибрежного города") });
    const deed = await prisma.deed.findFirst({ where: { id: deedId, gameId: id, quarry: true, disabled: false }, select: quarryDeedSelect });
    if (!deed) return reply.code(404).send({ error: "not_found", message: err(request, "Общее дело не найдено") });
    const body = workBody.parse(request.body);
    const pending = await prisma.quarryWork.count({ where: { teamId: m.team.id, deedId, status: "SUBMITTED" } });
    if (pending > 0) return reply.code(409).send({ error: "conflict", message: err(request, "Это общее дело уже на проверке: дождитесь решения администратора") });
    // Кто был: только участники команды; при деле с долей состава — не меньше доли (решение владельца 07.10).
    const members = await teamMembers(m.team.id);
    const ids = new Set(members.map((x) => x.id));
    const participants = [...new Set(body.participants.filter((u) => ids.has(u)))];
    if (participants.length === 0) return reply.code(400).send({ error: "bad_request", message: err(request, "Отметьте, кто был: им дело пойдёт в зачёт") });
    const need = deed.quorumPct != null ? Math.ceil((members.length * deed.quorumPct) / 100) : 0;
    if (participants.length < need) return reply.code(409).send({ error: "conflict", message: err(request, "Для этого дела нужно не меньше {n} участников из {m}", { n: need, m: members.length }) });
    const work = await prisma.quarryWork.create({ data: { gameId: id, teamId: m.team.id, deedId, byId: request.user!.id, participants, links: body.links, note: body.note, stones: deed.stones } });
    journal(id, "quarry_submitted", { teamId: m.team.id, userId: request.user!.id, vars: { user: await nick(request.user!.id), deed: deed.title } });
    publish(id, { type: "submissions", teamId: m.team.id });
    publish(id, { type: "quarry", teamId: m.team.id });
    if ((await gameRules(id)).adminDigest === "instant") notifyAdmins(id, "общее дело в Каменоломне", (locale) => msg(locale, "Команда «{team}» сдала общее дело «{deed}» в Каменоломне. Нужно проверить и принять или вернуть.", { team: m.team.name, deed: deed.title }));
    return reply.code(201).send({ work: { id: work.id, status: work.status, stones: work.stones } });
  });

  /** Очередь общих дел для администратора. */
  app.get("/api/games/:id/quarry/submissions", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await requireAdmin(request, reply, id))) return;
    const status = ((request.query as { status?: string }).status ?? "SUBMITTED") as string;
    const works = await prisma.quarryWork.findMany({ where: { gameId: id, status }, orderBy: { submittedAt: "asc" }, take: 200, include: { deed: { select: { title: true, description: true, stones: true, quorumPct: true } }, team: { select: { id: true, name: true, color: true, avatarId: true, stones: true } } } });
    const users = await prisma.user.findMany({ where: { id: { in: [...new Set([...works.map((w) => w.byId), ...works.flatMap((w) => w.participants)])] } }, select: { id: true, nickname: true, displayName: true } });
    const nameOf = new Map(users.map((u) => [u.id, u.displayName ?? u.nickname]));
    const sizes = new Map((await prisma.membership.groupBy({ by: ["teamId"], where: { team: { gameId: id } }, _count: { _all: true } })).map((g) => [g.teamId, g._count._all]));
    return { works: works.map((w) => ({ id: w.id, team: w.team, deed: w.deed, stones: w.stones, by: nameOf.get(w.byId) ?? "", participants: w.participants.map((u) => nameOf.get(u) ?? "").filter(Boolean), teamSize: sizes.get(w.teamId) ?? 0, links: w.links, note: w.note, status: w.status, submittedAt: w.submittedAt, decidedAt: w.decidedAt, adminComment: w.adminComment })) };
  });

  /** Решение администратора: принято — команде камни; возвращено — с комментарием. */
  app.post("/api/games/:id/quarry/works/:workId/decide", locked((r) => "quarry-work:" + (r.params as { workId: string }).workId, async (request, reply) => {
    const { id, workId } = request.params as { id: string; workId: string };
    if (!(await requireAdmin(request, reply, id))) return;
    const body = decideBody.parse(request.body);
    const work = await prisma.quarryWork.findFirst({ where: { id: workId, gameId: id }, include: { deed: { select: { title: true } } } });
    if (!work) return reply.code(404).send({ error: "not_found", message: err(request, "Сдача не найдена") });
    if (work.status !== "SUBMITTED") return reply.code(409).send({ error: "conflict", message: err(request, "Эта сдача уже рассмотрена") });
    const stones = body.approve ? work.stones : 0;
    await prisma.$transaction([
      prisma.quarryWork.update({ where: { id: workId }, data: { status: body.approve ? "APPROVED" : "REJECTED", decidedAt: new Date(), decidedById: request.user!.id, adminComment: body.comment } }),
      ...(stones > 0 ? [prisma.team.update({ where: { id: work.teamId }, data: { stones: { increment: stones } } })] : []),
    ]);
    if (body.approve) {
      journal(id, "quarry_approved", { teamId: work.teamId, userId: work.byId, vars: { deed: work.deed.title, n: stones } });
      notifyTeam(id, work.teamId, "Каменоломня: камни получены", (locale) => msg(locale, "Общее дело «{deed}» принято: команда получила камней — {n}. Камень мостит любую свободную дорогу на карте.", { deed: work.deed.title, n: stones }));
    } else {
      journal(id, "quarry_returned", { teamId: work.teamId, userId: work.byId, vars: { deed: work.deed.title, comment: body.comment ? `: ${body.comment}` : "" } });
      notifyTeam(id, work.teamId, "Каменоломня: дело вернули", (locale) => msg(locale, "Администратор вернул общее дело «{deed}».{comment}", { deed: work.deed.title, comment: body.comment ? ` ${body.comment}` : "" }));
    }
    publish(id, { type: "submissions", teamId: work.teamId });
    publish(id, { type: "quarry", teamId: work.teamId });
    publish(id, { type: "teams" });
    return { ok: true, stones };
  }));

  /**
   * Вымостить дорогу: камень списывается, свободная сторона открывается как пройденная (без дела).
   * Возвращённое администратором дело тоже можно вымостить (решение владельца 05.11 по вопросу участника
   * «почему здесь не могу нажать „вымостить дорогу“»): старая сдача стирается, сторона считается вымощенной.
   */
  app.post("/api/games/:id/edge-tasks/:taskId/pave", locked((r) => ["stones:" + (r.params as { id: string }).id, byTask(r)], async (request, reply) => {
    const { id, taskId } = request.params as { id: string; taskId: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!canWork(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Дорогу мостит капитан, заместитель или летописец") });
    if (!(await assertAwake(request, reply, id))) return;
    const task = await prisma.teamEdgeTask.findFirst({ where: { id: taskId, teamId: m.team.id }, include: { deed: { select: { title: true } } } });
    if (!task) return reply.code(404).send({ error: "not_found", message: err(request, "Дело не найдено") });
    if ((task.status !== "OPEN" && task.status !== "REJECTED") || task.sea) return reply.code(409).send({ error: "conflict", message: err(request, "Камнем мостят только свободную сухопутную сторону") });
    const team = await prisma.team.findUniqueOrThrow({ where: { id: m.team.id }, select: { stones: true } });
    if (team.stones < 1) return reply.code(409).send({ error: "conflict", message: err(request, "У команды нет камней: сдайте общее дело в Каменоломне") });
    const now = new Date();
    await prisma.$transaction([
      prisma.team.update({ where: { id: m.team.id }, data: { stones: { decrement: 1 } } }),
      prisma.teamEdgeTask.update({ where: { id: taskId }, data: { status: "APPROVED", paved: true, assignedToId: null, assignedById: null, assignedAt: null, takenById: request.user!.id, takenAt: now, submittedAt: now, decidedAt: now, note: "Вымощено камнем из Каменоломни", adminComment: "", links: [], participants: [] } }),
    ]);
    await revealNode(id, m.team.id, task.toKey);
    journal(id, "paved", { teamId: m.team.id, userId: request.user!.id, vars: { user: await nick(request.user!.id), deed: task.deed.title, taskId: task.id } });
    scheduleAwards(id);
    publish(id, { type: "tasks", teamId: m.team.id });
    publish(id, { type: "quarry", teamId: m.team.id });
    publish(id, { type: "teams" });
    return { ok: true, stones: team.stones - 1 };
  }));
}
