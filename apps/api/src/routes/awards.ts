import type { FastifyInstance } from "fastify";
import { byPerson, personalGrants, pickMembership } from "../services/membership.js";
import { prisma } from "../db.js";
import { requireUser } from "../auth.js";
import { err } from "../services/i18n.js";
import { gameClosed } from "../services/gameOpen.js";
import { requireAdmin, requireMember } from "./teamMap.js";
import { adminOrObserver } from "../services/access.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import { allStreaks, streakOf, summarize, userStreak } from "../services/awards.js";

/**
 * Зал наград (решение владельца 29.10): награды своей команды и личные, награды других команд, карточка участника
 * по нажатию на аватарку (фото, игровой ник, команда и роль, личные награды). Каталог наград лежит в @lotw/domain
 * и на клиенте тот же, сервер отдаёт только полученное: код, сколько раз, когда.
 */
/** Участник игры или её администратор (владелец 29.10: «почему админы не видят награды?!»): иначе 403. */
async function requireMemberOrAdmin(request: FastifyRequest, reply: FastifyReply, gameId: string): Promise<boolean> {
  const m = await prisma.membership.findFirst({ where: { userId: request.user!.id, team: { gameId } }, select: { teamId: true } });
  if (m) return true;
  const game = await prisma.game.findUnique({ where: { id: gameId }, include: { admins: { select: { userId: true } } } });
  if (game && adminOrObserver(request, game.admins)) return true;
  await reply.code(403).send({ error: "forbidden", message: err(request, "Вы не состоите в команде этой игры") });
  return false;
}

export async function awardRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireUser);

  /**
   * Сводка наград для участника (решение владельца 30.10): свои и командные награды, серия, и рейтинги наград — все
   * команды игры и все участники со своими значками, по убыванию числа наград (с повторами). Личные награды видны всем
   * участникам игры, как и в карточке участника.
   */
  app.get("/api/games/:id/awards", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    const userId = request.user!.id;
    const [grants, teams, members, streak] = await Promise.all([
      prisma.awardGrant.findMany({ where: { gameId: id }, select: { teamId: true, userId: true, code: true, key: true, at: true } }),
      prisma.team.findMany({ where: { gameId: id }, orderBy: { index: "asc" }, select: { id: true, name: true, color: true, avatarId: true, status: true } }),
      prisma.membership.findMany({ where: { team: { gameId: id } }, select: { userId: true, teamId: true, joinedAt: true, team: { select: { status: true } }, user: { select: { nickname: true, displayName: true, avatarId: true } } } }),
      userStreak(id, userId),
    ]);
    const total = (rows: ReturnType<typeof summarize>) => rows.reduce((a, g) => a + g.count, 0);
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "ru");
    const teamRows = teams.map((t) => ({ id: t.id, name: t.name, color: t.color, avatarId: t.avatarId, out: t.status !== "active", awards: summarize(grants.filter((g) => g.teamId === t.id && g.userId === "")) }));
    // Один человек — одна строка (решение владельца 10.11): команда — та, что в строю; одна и та же личная награда из двух команд — один раз.
    const memberRows = byPerson(members).map(({ main: mm }) => ({ userId: mm.userId, teamId: mm.teamId, name: mm.user.displayName || mm.user.nickname, avatarId: mm.user.avatarId, awards: summarize(personalGrants(grants, mm.userId)) }));
    return {
      userId,
      teamId: m.team.id,
      team: teamRows.find((t) => t.id === m.team.id)?.awards ?? [],
      mine: memberRows.find((r) => r.userId === userId)?.awards ?? summarize(personalGrants(grants, userId)),
      streak,
      teams: [...teamRows].sort((a, b) => total(b.awards) - total(a.awards) || byName(a, b)),
      members: memberRows.sort((a, b) => total(b.awards) - total(a.awards) || byName(a, b)),
    };
  });

  /** Администратор: награды всех команд и всех участников с сериями (решение владельца 29.10: «для админа плитку награды тоже»). */
  app.get("/api/games/:id/awards/admin", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await requireAdmin(request, reply, id))) return;
    const [teams, members, grants, streaks] = await Promise.all([
      prisma.team.findMany({ where: { gameId: id }, orderBy: { index: "asc" }, select: { id: true, name: true, color: true, avatarId: true } }),
      prisma.membership.findMany({ where: { team: { gameId: id } }, select: { userId: true, teamId: true, role: true, gameRole: true, joinedAt: true, team: { select: { status: true } }, user: { select: { nickname: true, displayName: true, avatarId: true } } } }).then((rows) => byPerson(rows).map((x) => x.main)),
      prisma.awardGrant.findMany({ where: { gameId: id }, select: { teamId: true, userId: true, code: true, key: true, at: true } }),
      allStreaks(id),
    ]);
    const empty = streakOf(new Set(), "");
    const byTeam = new Map(teams.map((t) => [t.id, t]));
    return {
      teams: teams.map((t) => ({ ...t, awards: summarize(grants.filter((g) => g.teamId === t.id && g.userId === "")) })),
      members: members.map((m) => {
        const st = streaks.get(m.userId) ?? empty;
        return { userId: m.userId, name: m.user.displayName || m.user.nickname, avatarId: m.user.avatarId, team: byTeam.get(m.teamId) ?? null, role: m.role, gameRole: m.gameRole, streak: { current: st.current, best: st.best }, awards: summarize(personalGrants(grants, m.userId)) };
      }).sort((a, b) => b.awards.reduce((x, g) => x + g.count, 0) - a.awards.reduce((x, g) => x + g.count, 0) || b.streak.current - a.streak.current),
    };
  });

  /** Награды другой команды той же игры. */
  app.get("/api/games/:id/awards/teams/:teamId", async (request, reply) => {
    const { id, teamId } = request.params as { id: string; teamId: string };
    if (!(await requireMemberOrAdmin(request, reply, id))) return;
    const team = await prisma.team.findFirst({ where: { id: teamId, gameId: id }, select: { id: true, name: true, color: true, avatarId: true } });
    if (!team) return reply.code(404).send({ error: "not_found", message: err(request, "Команда не найдена") });
    const rows = await prisma.awardGrant.findMany({ where: { gameId: id, teamId, userId: "" }, select: { code: true, at: true } });
    // Фото команды меняется в её профиле (решение владельца 04.11): право — у капитана этой команды (как у POST …/avatar).
    const canEdit = Boolean(await prisma.membership.findFirst({ where: { userId: request.user!.id, teamId, role: "CAPTAIN" }, select: { userId: true } }));
    // Ссылки-приглашения капитана и участников — администратору в профиле команды (решение владельца 04.11: «переносим тоже в профиль команды»).
    const game = await prisma.game.findUniqueOrThrow({ where: { id }, select: { admins: { select: { userId: true } } } });
    const canInvite = game.admins.some((a) => a.userId === request.user!.id);
    // Проходы между командой смотрящего и этой (решение владельца 15.11: «захожу в профиль другой команды, то вижу, сколько раз
    // она запрашивала у нас проход, и сколько мы у нее запрашивали»). Считаются все запросы, с любым исходом; у своей команды
    // и у администратора без команды строки нет.
    const mine = pickMembership(await prisma.membership.findMany({ where: { userId: request.user!.id, team: { gameId: id } }, select: { joinedAt: true, team: { select: { id: true, status: true } } } }));
    const passages = mine && mine.team.id !== teamId ? await Promise.all([
      prisma.passageRequest.count({ where: { gameId: id, requesterId: teamId, ownerId: mine.team.id } }),
      prisma.passageRequest.count({ where: { gameId: id, requesterId: mine.team.id, ownerId: teamId } }),
    ]).then(([fromThem, fromUs]) => ({ fromThem, fromUs })) : null;
    // Признаки «можно сделать» в завершённой игре ложные (решение владельца 03.12, services/gameOpen.ts): иначе на экране кнопки, которые отвечают отказом.
    const open = !(await gameClosed(id));
    return { team, awards: summarize(rows), canEdit: canEdit && open, canInvite: canInvite && open, passages };
  });

  /** Карточка участника: видна любому участнику игры. Ник — игровой (как в списках команды), без почты. */
  app.get("/api/games/:id/members/:userId/card", async (request, reply) => {
    const { id, userId } = request.params as { id: string; userId: string };
    if (!(await requireMemberOrAdmin(request, reply, id))) return;
    // Из двух команд человека (выбывшая и новая, 10.11) — та, что в строю.
    const member = pickMembership(await prisma.membership.findMany({ where: { userId, team: { gameId: id } }, select: { role: true, gameRole: true, joinedAt: true, user: { select: { nickname: true, displayName: true, avatarId: true } }, team: { select: { id: true, name: true, color: true, status: true } } } }));
    if (!member) return reply.code(404).send({ error: "not_found", message: err(request, "Участник не найден") });
    const [rows, streak] = await Promise.all([
      prisma.awardGrant.findMany({ where: { gameId: id, userId }, select: { userId: true, code: true, key: true, at: true } }).then((g) => personalGrants(g, userId)),
      userStreak(id, userId),
    ]);
    return {
      name: member.user.displayName || member.user.nickname,
      avatarId: member.user.avatarId,
      team: member.team,
      role: member.role,
      gameRole: member.gameRole,
      awards: summarize(rows),
      streak: { current: streak.current, best: streak.best },
    };
  });
}
