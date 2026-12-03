import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { prisma } from "../db.js";
import { assertAwake, gameDaytime } from "../services/daytime.js";
import { publish } from "../services/events.js";
import { defineView } from "../services/views.js";
import { requireUser } from "../auth.js";
import { err } from "../services/i18n.js";
import { gameClosed } from "../services/gameOpen.js";
import { isLeader, requireActiveMember, requireAdmin, requireMember } from "./teamMap.js";
import { formatRange, loadBook, refToIndex, parseRef, verseText, type BibleBook } from "../services/bible.js";
import { afterReject, approveAttack, ATTACK_MIN_RUN, CANCEL_PENALTY, cancelAttack, defenseNeed, defenseNeedReal, defenseScore, gameRules, hasRun, launchAttack, maybeRepel, minBidFor, startAttack, submitAttack, submitDefense, sumVerses, sweep, toRanges, userVerses, warOptions, type BattleWithEntries } from "../services/battles.js";
import type { Rules } from "../services/rules.js";
import { notifyAdmins, notifyTeam, notifyUser } from "../services/notify.js";
import { declareSiege, siegeOptions } from "../services/siege.js";
import { activeMsBetween, awakeMsBetween, BOOKS, dayLight, stormState } from "@lotw/domain";
import { journal, nick } from "../services/journal.js";
import { peaceDoublesDefense, violatePeace } from "../services/peace.js";
import { wallOf, wallVersesOf } from "../services/wall.js";
import { answerCap, returnedByTimeout } from "../services/learned.js";
import { battleVisibleTo } from "../services/visibility.js";

const BOOK_BY_CODE = new Map(BOOKS.map((b) => [b.code, b]));
const declareBody = z.object({ bid: z.number().int().min(1).max(100000) });
const entryBody = z.object({
  verses: z.array(z.number().int().min(0)).min(1).max(3000),
  links: z.array(z.string().trim().url().max(500)).min(1).max(20),
  note: z.string().trim().max(500).default(""),
  /** Отметка за участника своей команды (решение владельца 07.11): капитан, заместитель или летописец. */
  forUserId: z.string().trim().min(1).max(64).optional(),
});
const passageBody = z.object({ from: z.string().trim().min(3).max(12), to: z.string().trim().min(3).max(12) });
const decideBody = z.object({ approve: z.boolean(), comment: z.string().trim().max(1000).default("") });
const expireBody = z.object({ comment: z.string().trim().max(1000).default("") });

const teamSelect = { select: { id: true, index: true, name: true, color: true, avatarId: true } } as const;
const include = { entries: { orderBy: { createdAt: "asc" as const } }, attacker: teamSelect, defender: teamSelect, allies: true } as const;
type TeamLite = { id: string; name: string; color: string; index: number };
type AllianceRow = { id: string; victimId: string; allyId: string; status: "PROPOSED" | "ACTIVE" | "DECLINED" };
type Full = BattleWithEntries & { attacker: TeamLite; defender: TeamLite; allies: AllianceRow[] };
/** Живые команды игры (не выбывшие). */
const aliveTeams = (gameId: string) => prisma.team.findMany({ where: { gameId, NOT: { status: "defeated" } }, select: { id: true, index: true, name: true, color: true, avatarId: true }, orderBy: { index: "asc" } });
/** Сторона команды в испытании: претендент, хранитель или действующий союзник хранителей (учит стихи ответа). */
const sideOf = (b: { attackerId: string; defenderId: string; allies: AllianceRow[] }, teamId: string): "ATTACK" | "DEFENSE" | null =>
  b.attackerId === teamId ? "ATTACK" : b.defenderId === teamId || b.allies.some((a) => a.allyId === teamId && a.status === "ACTIVE") ? "DEFENSE" : null;

function versesOf(book: BibleBook, start: number, end: number) {
  return Array.from({ length: end - start + 1 }, (_, i) => ({ idx: start + i, ref: formatRange(book, start + i, start + i), text: verseText(book, start + i) }));
}

/**
 * Часы стороны (решение владельца 03.11: «при нажатии видно было время, сколько на таймере получилось от момента старта
 * таймера… чтобы это и во время заучивания было видно, таймер тикал… когда уже отправлен на проверку, таймер остановился,
 * но был виден»). `ms` — сколько натикало к моменту `at`; пока `running`, клиент дотикивает сам. Часы вызова — по часам
 * без штормов минус стоп-часы проверки (как T в `launchAttack`); часы ответа — дневное время с «Испытать», считаются от
 * срока ответа (он сдвигается при возврате записи, поэтому время на проверке не входит): прошло = T − осталось.
 * `limit` — T хранителей: сколько всего им отпущено. `why` — отчего часы стоят: проверка, ночь, шторм или итог.
 */
export interface ClockDto { ms: number; running: boolean; at: string; limit: number | null; why: "review" | "night" | "storm" | "over" | null }
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
function attackClockOf(b: Full, rules: Rules, now: Date, storm: boolean): ClockDto | null {
  if (!b.startedAt) return null;
  const live = b.status === "ATTACK";
  const end = b.attackDoneAt ?? (live ? now : b.resolvedAt ?? now);
  const ms = Math.max(0, activeMsBetween(rules.timeZone, b.startedAt, end, rules.storms) - b.attackPausedMs);
  const running = live && !b.attackDoneAt && !storm;
  return { ms, running, at: now.toISOString(), limit: null, why: running ? null : !live ? "over" : b.attackDoneAt ? "review" : "storm" };
}
function defenseClockOf(b: Full, rules: Rules, now: Date, storm: boolean, night: boolean): ClockDto | null {
  if (!b.attackLaunchedAt || !b.startedAt || !b.attackDoneAt || !b.defenseDeadline) return null;
  const live = b.status === "DEFENSE";
  const limit = Math.max(rules.minAnswerSeconds * 1000, activeMsBetween(rules.timeZone, b.startedAt, b.attackDoneAt, rules.storms) - b.attackPausedMs);
  const end = b.defenseDoneAt ?? (live ? now : b.resolvedAt ?? now);
  const left = end.getTime() >= b.defenseDeadline.getTime() ? 0 : awakeMsBetween(rules.timeZone, end, b.defenseDeadline, rules.storms);
  const running = live && !b.defenseDoneAt && !storm && !night;
  return { ms: clamp(limit - left, 0, limit), running, at: now.toISOString(), limit, why: running ? null : !live ? "over" : b.defenseDoneAt ? "review" : storm ? "storm" : "night" };
}

/**
 * Испытание в ответе: отрывки с текстом, суммы, записи своей стороны, мои отмеченные стихи. Админ видит всё.
 * Претенденты не видят ни отрывка, ни сумм хранителей, пока испытание идёт (утечка закрыта 18.09).
 * Часы вызова — претендентам и администратору, часы ответа — хранителям (с союзником) и администратору.
 */
async function view(b: Full, users: Map<string, string>, forTeamId: string | null, userId: string | null, rules: Rules) {
  const now = new Date();
  const storm = stormState(rules.storms, rules.timeZone, now).active, night = dayLight(rules.timeZone, now).phase === "night";
  const book = await loadBook(b.bookCode);
  const range = (s: number, e: number) => (book ? formatRange(book, s, e) : `${s}–${e}`);
  const mySide = forTeamId === null ? null : sideOf(b, forTeamId);
  const myAlliance = forTeamId ? b.allies.find((a) => a.allyId === forTeamId && a.status !== "DECLINED") ?? null : null;
  const showAttackText = forTeamId === null || mySide === "ATTACK";
  const showDefenseText = forTeamId === null || mySide === "DEFENSE";
  const live = b.status === "QUEUED" || b.status === "ATTACK" || b.status === "DEFENSE";
  const hideDefense = mySide === "ATTACK" && live;
  const passage = b.passageStart != null && b.passageEnd != null && book ? { ref: range(b.passageStart, b.passageEnd), start: b.passageStart, end: b.passageEnd, verses: showAttackText ? versesOf(book, b.passageStart, b.passageEnd) : null } : null;
  const defensePassage = !hideDefense && b.defenseStart != null && b.defenseEnd != null && book ? { ref: range(b.defenseStart, b.defenseEnd), start: b.defenseStart, end: b.defenseEnd, verses: showDefenseText ? versesOf(book, b.defenseStart, b.defenseEnd) : null } : null;
  const entries = b.entries
    .filter((e) => forTeamId === null || e.teamId === forTeamId)
    .map((e) => ({ id: e.id, side: e.side, userId: e.userId, nickname: users.get(e.userId) ?? "?", ref: range(e.startIdx, e.endIdx), start: e.startIdx, end: e.endIdx, verses: e.endIdx - e.startIdx + 1, weight: e.weight, links: e.links, note: e.note, status: e.status, adminComment: e.adminComment, carried: e.carried, createdAt: e.createdAt }));
  const my = mySide && userId ? [...userVerses(b.entries, mySide, userId)] : [];
  const learned = mySide && userId && forTeamId && live ? [...(await learnedVerses(b.gameId, b.id, b.bookCode, userId, forTeamId))] : [];
  // Защитный союз (решение владельца 22.10): список союзников всем; хранителям нарушенного мира — кого ещё можно позвать.
  const shown = b.allies.filter((a) => a.status !== "DECLINED");
  const teams = shown.length || (b.violation && live && forTeamId === b.defenderId) ? await aliveTeams(b.gameId) : [];
  const allies = shown.map((a) => ({ id: a.id, status: a.status, team: teams.find((t) => t.id === a.allyId) ?? { id: a.allyId, index: 0, name: "?", color: "#888" } }));
  const allyCandidates = b.violation && live && forTeamId === b.defenderId && teams.length >= 3 ? teams.filter((t) => t.id !== b.attackerId && t.id !== b.defenderId && !shown.some((a) => a.allyId === t.id)) : [];
  // Стена в расчёте ответа (вопрос игрока, решение владельца 06.11): хранителям и действующему союзнику во время ответа —
  // толщина стены этого города, чтобы видеть заранее, хватит ли её. Претендентам толщина стены не показывается.
  const keeperSide = forTeamId !== null && (forTeamId === b.defenderId || myAlliance?.status === "ACTIVE");
  const wall = keeperSide && b.status === "DEFENSE" && !b.defenseDoneAt ? await wallOf(b.defenderId, b.nodeKey) : null;
  return {
    id: b.id, nodeKey: b.nodeKey, bookCode: b.bookCode, bookName: BOOK_BY_CODE.get(b.bookCode)?.nameRu ?? b.bookCode, status: b.status, sumMode: b.sumMode, bid: b.bid, defenseBid: hideDefense ? null : b.defenseBid,
    violation: b.violation, defenseFactor: b.defenseFactor, defenseNeed: defenseNeed(b), cancelPenalty: CANCEL_PENALTY, allies, allyCandidates, myAlliance: myAlliance ? { id: myAlliance.id, status: myAlliance.status } : null,
    attacker: b.attacker, defender: b.defender, mySide, passage, defensePassage,
    declaredAt: b.declaredAt, startedAt: b.startedAt, attackDeadline: b.attackDeadline, attackDoneAt: b.attackDoneAt, attackApprovedAt: b.attackApprovedAt, attackLaunchedAt: b.attackLaunchedAt,
    defenseDeadline: b.defenseDeadline, defenseDoneAt: b.defenseDoneAt, resolvedAt: b.resolvedAt,
    attackSum: sumVerses(b.entries, "ATTACK", false), attackApproved: sumVerses(b.entries, "ATTACK", true),
    // Стихи хранителей: defenseSum и defenseApproved — зачтённые (× множитель мира, решение владельца 29.11), их и сравнивают
    // с defenseNeed; настоящие — defenseLearned и defenseLearnedApproved; defenseNeedReal — сколько настоящих нужно.
    defenseSum: hideDefense ? 0 : defenseScore(b, false), defenseApproved: hideDefense ? 0 : defenseScore(b, true),
    defenseLearned: hideDefense ? 0 : sumVerses(b.entries, "DEFENSE", false), defenseLearnedApproved: hideDefense ? 0 : sumVerses(b.entries, "DEFENSE", true), defenseNeedReal: defenseNeedReal(b),
    entries, myVerses: my, learnedVerses: learned, bookTotal: book?.total ?? null,
    attackClock: forTeamId === null || mySide === "ATTACK" ? attackClockOf(b, rules, now, storm) : null,
    defenseClock: forTeamId === null || mySide === "DEFENSE" ? defenseClockOf(b, rules, now, storm, night) : null,
    wall: wall ? { verses: wall.verses, blocks: wall.blocks } : null,
  };
}

/**
 * Стихи книги, которые участник снова сдать не может: принятые у него в других испытаниях этой игры (на любой стороне)
 * и сданные блоками стены (01.11) — в какой бы команде он тогда ни был. Стихи, выученные в другой команде, закрыты и без
 * проверки (решение владельца 17.11: после проигрыша участники переходят в другие команды и «уже не могли учить те,
 * которые учили будучи в другой команде» — ни для стены, ни для вызова, ни для ответа): хватает того, что запись была
 * отмечена там и не возвращена администратором как негодная. Запись, возвращённая вместе с концом хода («Время вышло»:
 * сторона проиграла по сроку, и её непроверенные записи вернулись разом), — не негодная: стихи закрыты.
 * `teamId` — команда, за которую участник играет сейчас. В своей команде правило прежнее (03.10): закрыто только
 * принятое. Новой команде такие стихи и не засчитываются: в ответ сами ложатся только записи своей команды
 * (services/battles.ts → carryLearnedVerses).
 */
export async function learnedVerses(gameId: string, battleId: string, bookCode: string, userId: string, teamId: string): Promise<Set<number>> {
  const [past, timedOut, wall] = await Promise.all([
    // Своя команда: принятое в других испытаниях. Другая команда: всё отмеченное и не возвращённое — и в этом же испытании,
    // если участника перевели между его сторонами.
    prisma.battleEntry.findMany({ where: { userId, carried: false, battle: { gameId, bookCode }, OR: [{ status: "APPROVED", NOT: { battleId } }, { status: { in: ["SUBMITTED", "APPROVED"] }, NOT: { teamId } }] }, select: { startIdx: true, endIdx: true } }),
    prisma.battleEntry.findMany({ where: { userId, carried: false, status: "REJECTED", NOT: { teamId }, battle: { gameId, bookCode, status: { in: ["WON", "EXPIRED"] } } }, select: { startIdx: true, endIdx: true, side: true, decidedAt: true, battle: { select: { status: true, resolvedAt: true } } } }),
    wallVersesOf(gameId, bookCode, userId),
  ]);
  const out = new Set<number>(wall);
  for (const e of past) for (let i = e.startIdx; i <= e.endIdx; i++) out.add(i);
  for (const e of timedOut) if (returnedByTimeout(e)) for (let i = e.startIdx; i <= e.endIdx; i++) out.add(i);
  return out;
}
/** Отказ «ставка выше предела ответа»: сколько хранители могут ответить и из чего это число сложено (31.10, 17.11). */
function overCap(request: FastifyRequest, max: number, members: number, verses: number, closed: number): string {
  return closed > 0
    ? err(request, "Ставка не больше {max} стихов: столько хранители могут ответить ({n} участников × {v} стихов книги, без {k} выученных в другой команде)", { max, n: members, v: verses, k: closed })
    : err(request, "Ставка не больше {max} стихов: столько хранители могут ответить ({n} участников × {v} стихов книги)", { max, n: members, v: verses });
}

async function nicknames(ids: string[]): Promise<Map<string, string>> {
  const rows = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, nickname: true, displayName: true } });
  return new Map(rows.map((u) => [u.id, u.displayName || u.nickname]));
}
const usersOf = (battles: Full[]) => nicknames([...new Set(battles.flatMap((b) => b.entries.map((e) => e.userId)))]);

const visibleTo = battleVisibleTo;

const battlesView = defineView("battles", { scope: "team", events: ["battles", "submissions", "teams", "cities"], compute: async (gameId, teamId) => {
  await sweep(gameId);
  const battles: Full[] = (await prisma.battle.findMany({ where: { gameId, OR: [{ attackerId: teamId }, { defenderId: teamId }, { allies: { some: { allyId: teamId, status: { in: ["PROPOSED", "ACTIVE"] } } } }] }, orderBy: { declaredAt: "desc" }, include, take: 30 })).filter((b) => visibleTo(b, teamId));
  return { battles, users: await usersOf(battles) };
} });

export async function battleRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("preHandler", requireUser);

  /** Сводка по войне за город для команды. */
  app.get("/api/games/:id/my-city/:nodeKey/war", async (request, reply) => {
    const { id, nodeKey } = request.params as { id: string; nodeKey: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    await sweep(id);
    const node = await prisma.mapNode.findUnique({ where: { gameId_key: { gameId: id, key: nodeKey } } });
    if (!node || node.kind !== "CITY") return reply.code(404).send({ error: "not_found", message: err(request, "Город не найден") });
    const reached = await prisma.teamNodeState.findUnique({ where: { teamId_nodeKey: { teamId: m.team.id, nodeKey } } });
    if (!reached) return reply.code(403).send({ error: "forbidden", message: err(request, "Ваша команда ещё не дошла до этого города") });
    const options = await warOptions(id, m.team.id, nodeKey);
    const battles = (await prisma.battle.findMany({ where: { gameId: id, nodeKey, OR: [{ attackerId: m.team.id }, { defenderId: m.team.id }] }, orderBy: { declaredAt: "desc" }, include, take: 10 })).filter((b) => visibleTo(b, m.team.id));
    const users = await usersOf(battles);
    const queue = await prisma.battle.count({ where: { gameId: id, nodeKey, status: "QUEUED" } });
    // Осада делами: доступна для города с максимумом защиты после срока закрепления.
    const so = await siegeOptions(id, m.team.id, nodeKey);
    const sieges = await prisma.siege.findMany({ where: { gameId: id, nodeKey, OR: [{ attackerId: m.team.id }, { defenderId: m.team.id }] }, orderBy: { startedAt: "desc" }, take: 5 });
    const teamsById = new Map((await prisma.team.findMany({ where: { gameId: id }, select: { id: true, name: true, color: true, avatarId: true } })).map((t) => [t.id, t]));
    const siege = { available: so.available, canDeclare: so.canDeclare, reason: so.reason ? err(request, so.reason) : null, days: so.days, deedPoints: so.deedPoints, list: sieges.map((s) => ({ id: s.id, status: s.status, startedAt: s.startedAt, endsAt: s.endsAt, attackerPoints: s.attackerPoints, defenderPoints: s.defenderPoints, attacker: teamsById.get(s.attackerId) ?? null, defender: teamsById.get(s.defenderId) ?? null, mine: s.attackerId === m.team.id ? "ATTACK" : "DEFENSE" })) };
    const rules = await gameRules(id);
    return { ...options, reason: options.reason ? err(request, options.reason) : null, queue, siege, battles: await Promise.all(battles.map((b) => view(b, users, m.team.id, request.user!.id, rules))), daytime: await gameDaytime(id) };
  });

  /** Объявить осаду делами (капитан или заместитель): город с максимумом защиты после срока закрепления. */
  app.post("/api/games/:id/my-city/:nodeKey/siege", async (request, reply) => {
    const { id, nodeKey } = request.params as { id: string; nodeKey: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!(await assertAwake(request, reply, id))) return;
    if (!isLeader(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Осаду объявляет капитан") });
    const game = await prisma.game.findUnique({ where: { id }, select: { status: true, victoryAt: true } });
    if (game?.status !== "ACTIVE") return reply.code(409).send({ error: "conflict", message: err(request, "Игра не идёт") });
    // Празднование победы (решение владельца 26.11, разбор): город победителя в эти трое суток отнять нельзя.
    if (game.victoryAt) return reply.code(409).send({ error: "victory", message: err(request, "Празднование победы: вызовов и осад больше нет") });
    const reached = await prisma.teamNodeState.findUnique({ where: { teamId_nodeKey: { teamId: m.team.id, nodeKey } } });
    if (!reached) return reply.code(403).send({ error: "forbidden", message: err(request, "Ваша команда ещё не дошла до этого города") });
    await sweep(id);
    const r = await declareSiege(id, m.team.id, nodeKey);
    if (!r.ok) return reply.code(409).send({ error: "conflict", message: err(request, r.message) });
    return reply.code(201).send({ id: r.id, endsAt: r.endsAt });
  });

  /** Админ: осады игры. */
  app.get("/api/games/:id/sieges", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await requireAdmin(request, reply, id))) return;
    await sweep(id);
    const rows = await prisma.siege.findMany({ where: { gameId: id }, orderBy: { startedAt: "desc" }, take: 50 });
    const teams = new Map((await prisma.team.findMany({ where: { gameId: id }, select: { id: true, name: true, color: true, avatarId: true } })).map((t) => [t.id, t]));
    const books = new Map((await prisma.mapNode.findMany({ where: { gameId: id, key: { in: rows.map((r) => r.nodeKey) } }, select: { key: true, bookCode: true } })).map((n) => [n.key, n.bookCode ?? ""]));
    return { sieges: rows.map((s) => ({ ...s, bookCode: books.get(s.nodeKey) ?? "", attacker: teams.get(s.attackerId) ?? null, defender: teams.get(s.defenderId) ?? null })) };
  });

  /** Все битвы команды: активные и последние завершённые. */
  app.get("/api/games/:id/my-battles", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    // Испытания команды из базы — готовый ответ (services/views.ts); вид для участника (свои стихи, выученное) строится из него.
    const [{ battles, users }, rules] = await Promise.all([battlesView(id, m.team.id), gameRules(id)]);
    return { battles: await Promise.all(battles.map((b) => view(b, users, m.team.id, request.user!.id, rules))), daytime: await gameDaytime(id) };
  });

  /** Текст всей книги (для выбора отрывка обороны капитаном). */
  /**
   * Карта книги (решение владельца 02.11: «должен быть интерфейс, где видна вся книга и стихи, которые уже заучены, горят
   * зелёным… для одного человека эти стихи могут быть закрыты, а для другого открыты»; «нужно и у претендентов… и в
   * блоках города»): по каждому участнику своей команды — стихи книги, сданные раньше (испытания и стена: второй раз не
   * считаются), отмеченные в указанном испытании, и план заучивания (кто какой стих учит). Испытание — только своей
   * стороне и в её фазу: претендентам в вызове, хранителям в ответе.
   */
  app.get("/api/games/:id/book-map", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    const q = z.object({ book: z.string().regex(/^[a-z0-9]+$/), battle: z.string().min(1).optional() }).parse(request.query);
    const b = q.battle ? await prisma.battle.findFirst({ where: { id: q.battle, gameId: id }, include: { entries: true } }) : null;
    if (q.battle && !b) return reply.code(404).send({ error: "not_found", message: err(request, "Испытание не найдено") });
    let side: "ATTACK" | "DEFENSE" | null = null;
    if (b) {
      side = b.attackerId === m.team.id ? "ATTACK" : b.defenderId === m.team.id ? "DEFENSE" : null;
      if (!side) return reply.code(403).send({ error: "forbidden", message: err(request, "Ваша команда не участвует в этом испытании") });
      if (b.status !== side) return reply.code(409).send({ error: "conflict", message: err(request, side === "ATTACK" ? "Вызов сейчас не идёт" : "Ответ сейчас не идёт") });
      if (b.bookCode !== q.book) return reply.code(400).send({ error: "validation", message: err(request, "Книга не совпадает с испытанием") });
    }
    const book = await loadBook(q.book);
    if (!book) return reply.code(409).send({ error: "conflict", message: err(request, "Текст этой книги ещё не загружен") });
    const [members, plan] = await Promise.all([
      prisma.membership.findMany({ where: { teamId: m.team.id }, select: { userId: true, gameRole: true, role: true } }),
      prisma.learnPlan.findMany({ where: { teamId: m.team.id, bookCode: q.book }, select: { idx: true, userId: true } }),
    ]);
    const names = await nicknames(members.map((x) => x.userId));
    const rows = await Promise.all(members.map(async (x) => {
      const learned = await learnedVerses(id, b?.id ?? "", q.book, x.userId, m.team.id);
      const marked = new Set<number>();
      if (b && side) for (const e of b.entries) if (e.userId === x.userId && e.side === side && e.status !== "REJECTED") for (let i = e.startIdx; i <= e.endIdx; i++) marked.add(i);
      return { userId: x.userId, name: names.get(x.userId) ?? "?", role: x.gameRole, captain: x.role === "CAPTAIN", learned: [...learned].sort((p, q2) => p - q2), marked: [...marked].sort((p, q2) => p - q2) };
    }));
    rows.sort((p, q2) => Number(q2.captain) - Number(p.captain) || p.name.localeCompare(q2.name, "ru"));
    const passage = b && side === "DEFENSE" && b.defenseStart != null && b.defenseEnd != null ? { start: b.defenseStart, end: b.defenseEnd }
      : b && side === "ATTACK" && b.passageStart != null && b.passageEnd != null ? { start: b.passageStart, end: b.passageEnd } : null;
    // Сколько уже есть у стороны в этом испытании (отмечено и зачтено, с весом воина) — для итога на карте.
    // У хранителей have — зачтённое (× множитель мира, 29.11), как и need; factor — сам множитель (1 у претендентов).
    const have = b && side ? (side === "DEFENSE" ? defenseScore(b, false) : sumVerses(b.entries, side, false)) : null;
    const factor = b && side === "DEFENSE" ? Math.max(1, b.defenseFactor) : 1;
    return { book: { code: book.code, name: BOOKS.find((x) => x.code === q.book)?.nameRu ?? q.book, verseCounts: book.verseCounts, total: book.total }, need: b ? (side === "ATTACK" ? b.bid : defenseNeed(b)) : null, have, factor, passage, canPlan: isLeader(m) && !(await gameClosed(id)), members: rows, plan };
  });

  /** План заучивания: капитан отмечает (или снимает отметку), кто из команды учит стих книги. Того, кто стих уже сдал, отметить нельзя. */
  app.post("/api/games/:id/book-plan", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!isLeader(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Распределяет стихи капитан") });
    // Один стих (idx) или отрезок (from–to, включительно) — проведённый пальцем по карте или блок стены (решение владельца 02.11).
    const body = z.object({ book: z.string().regex(/^[a-z0-9]+$/), idx: z.number().int().min(0).max(100_000).optional(), from: z.number().int().min(0).max(100_000).optional(), to: z.number().int().min(0).max(100_000).optional(), userId: z.string().min(1), on: z.boolean() }).parse(request.body);
    const from = body.idx ?? body.from, to = body.idx ?? body.to;
    if (from == null || to == null || to < from || to - from > 500) return reply.code(400).send({ error: "validation", message: err(request, "Такого стиха в книге нет") });
    const member = await prisma.membership.findFirst({ where: { teamId: m.team.id, userId: body.userId }, select: { userId: true } });
    if (!member) return reply.code(404).send({ error: "not_found", message: err(request, "Участник не в вашей команде") });
    const book = await loadBook(body.book);
    if (!book || to >= book.total) return reply.code(400).send({ error: "validation", message: err(request, "Такого стиха в книге нет") });
    const idxs = Array.from({ length: to - from + 1 }, (_, i) => from + i);
    if (body.on) {
      const learned = await learnedVerses(id, "", body.book, body.userId, m.team.id);
      if (idxs.some((i) => learned.has(i))) return reply.code(409).send({ error: "conflict", message: err(request, idxs.length > 1 ? "Часть этих стихов участник уже сдавал" : "Этот стих участник уже сдавал") });
      await prisma.learnPlan.createMany({ data: idxs.map((idx) => ({ gameId: id, teamId: m.team.id, bookCode: body.book, idx, userId: body.userId, createdById: request.user!.id })), skipDuplicates: true });
    } else {
      await prisma.learnPlan.deleteMany({ where: { teamId: m.team.id, bookCode: body.book, idx: { gte: from, lte: to }, userId: body.userId } });
    }
    publish(id, { type: "battles", teamId: m.team.id });
    return { ok: true };
  });

  app.get("/api/games/:id/battles/:battleId/book", async (request, reply) => {
    const { id, battleId } = request.params as { id: string; battleId: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    const b = await prisma.battle.findFirst({ where: { id: battleId, gameId: id, OR: [{ attackerId: m.team.id }, { defenderId: m.team.id }, { allies: { some: { allyId: m.team.id, status: "ACTIVE" } } }] } });
    if (!b) return reply.code(404).send({ error: "not_found", message: err(request, "Испытание не найдено") });
    const book = await loadBook(b.bookCode);
    if (!book) return reply.code(409).send({ error: "conflict", message: err(request, "Текст этой книги ещё не загружен") });
    return { code: book.code, name: BOOK_BY_CODE.get(book.code)?.nameRu ?? book.code, verseCounts: book.verseCounts, chapters: book.chapters ?? null, total: book.total };
  });

  /** Бросить вызов (только капитан или заместитель): количество стихов (сумма по участникам). Если испытание уже идёт — очередь. */
  app.post("/api/games/:id/my-city/:nodeKey/war", async (request, reply) => {
    const { id, nodeKey } = request.params as { id: string; nodeKey: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!(await assertAwake(request, reply, id))) return;
    if (!isLeader(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Вызов бросает капитан") });
    const game = await prisma.game.findUnique({ where: { id }, select: { status: true, name: true, victoryAt: true } });
    if (game?.status !== "ACTIVE") return reply.code(409).send({ error: "conflict", message: err(request, "Игра не идёт") });
    // Празднование победы (решение владельца 26.11, разбор): город победителя в эти трое суток отнять нельзя.
    if (game.victoryAt) return reply.code(409).send({ error: "victory", message: err(request, "Празднование победы: вызовов и осад больше нет") });
    const reached = await prisma.teamNodeState.findUnique({ where: { teamId_nodeKey: { teamId: m.team.id, nodeKey } } });
    if (!reached) return reply.code(403).send({ error: "forbidden", message: err(request, "Ваша команда ещё не дошла до этого города") });
    await sweep(id);
    const o = await warOptions(id, m.team.id, nodeKey);
    if (!o.canDeclare || !o.owner) return reply.code(409).send({ error: "conflict", message: err(request, o.reason ?? "Нельзя бросить вызов") });
    const body = declareBody.parse(request.body);
    if (body.bid < o.minBid) return reply.code(400).send({ error: "validation", message: err(request, "Минимальная ставка на этот город для вашей команды — {min} стихов", { min: o.minBid }) });
    // Городская стена (решение владельца 31.10): ставка не выше того, что хранители могут ответить.
    if (o.maxBid !== null && body.bid > o.maxBid) return reply.code(400).send({ error: "validation", message: overCap(request, o.maxBid, o.ownerMembers ?? 0, o.bookVerses ?? 0, o.maxBidClosed) });
    const node = await prisma.mapNode.findUniqueOrThrow({ where: { gameId_key: { gameId: id, key: nodeKey } } });
    const sumMode = node.sumMode || body.bid >= (o.bookVerses ?? Infinity);
    if (sumMode && !node.sumMode) await prisma.mapNode.update({ where: { id: node.id }, data: { sumMode: true } });
    const active = await prisma.battle.count({ where: { gameId: id, nodeKey, status: { in: ["ATTACK", "DEFENSE"] } } });
    // Сгоревший раньше вызов этой команды этому городу: в очереди — после всех, кто встал раньше.
    const last = await prisma.battle.findFirst({ where: { gameId: id, nodeKey, attackerId: m.team.id, status: { in: ["EXPIRED", "WON", "REPELLED"] } }, orderBy: { resolvedAt: "desc" }, select: { status: true } });
    const created = await prisma.battle.create({ data: { gameId: id, nodeKey, bookCode: node.bookCode!, attackerId: m.team.id, defenderId: o.owner.id, bid: body.bid, sumMode, status: "QUEUED", afterBurn: last?.status === "EXPIRED", defenseCap: o.maxBid } });
    // Вызов при действующем мире нарушает его (решение владельца 22.10). Две команды в игре — защита города вдвое;
    // три и больше — хранители могут просить третью команду о защитном союзе.
    // Мир без срока или до конца игры (из партий до правила 22.10) защиту не удваивает (решение владельца 29.11: «для тех
    // команд, которые заключили навсегда, отмени X2»): вызов отмечается нарушением мира, как при трёх командах, — хранители
    // видят его и «мир нарушен».
    const broken = await violatePeace(id, m.team.id, o.owner.id, node.bookCode ?? "");
    if (broken) {
      const alive = await prisma.team.count({ where: { gameId: id, NOT: { status: "defeated" } } });
      if (alive <= 2 && !peaceDoublesDefense(broken.days)) {
        await prisma.battle.update({ where: { id: created.id }, data: { violation: true } });
      } else if (alive <= 2) {
        // Каждый стих хранителей в ответе считается за два (решение владельца 29.11: «Хранители учат 10 а считается за 20!!!!»);
        // need — сколько настоящих стихов хватит (ставка ÷ 2 вверх, в пределах предела ответа).
        const doubled = await prisma.battle.update({ where: { id: created.id }, data: { defenseFactor: 2 } });
        const need = defenseNeedReal(doubled);
        notifyTeam(id, o.owner.id, "защита города {book} удвоена", "Мир нарушен, а в игре только две команды: каждый ваш стих в ответе за город {book} считается за два — для ответа хватит {need}.", { book: node.bookCode ?? "", need });
        notifyTeam(id, m.team.id, "защита города {book} удвоена", "Вы нарушили мир: стихи хранителей города {book} считаются за два.", { book: node.bookCode ?? "" });
        for (const tid of [o.owner.id, m.team.id]) journal(id, "defense_doubled", { teamId: tid, vars: { book: node.bookCode ?? "", need } });
      } else {
        await prisma.battle.update({ where: { id: created.id }, data: { violation: true } });
        notifyTeam(id, o.owner.id, "мир нарушен: можно позвать союзника", "Команда «{team}» нарушила мир вызовом вашему городу {book}. Вы можете попросить другую команду о защитном союзе: её участники будут учить стихи ответа вместе с вами. Кнопка — в карточке испытания.", { team: m.team.name, book: node.bookCode ?? "" });
      }
    }
    if (active === 0) await startAttack(created.id);
    publish(id, { type: "battles", teamId: m.team.id });
    publish(id, { type: "battles", teamId: o.owner.id });
    // Хранители о вызове узнают только после одобрения записей претендентов (решение владельца 31.10): новость — только претендентам, письма хранителям нет.
    journal(id, active === 0 ? "trial_declared" : "trial_queued", { everyone: false, teamId: m.team.id, vars: { team: m.team.name, other: o.owner.name, book: node.bookCode ?? "" } });
    return reply.code(201).send({ id: created.id, status: active === 0 ? "ATTACK" : "QUEUED", sumMode });
  });

  /** Поднять ставку, пока вызов в очереди (капитан или заместитель). */
  app.post("/api/games/:id/battles/:battleId/bid", async (request, reply) => {
    const { id, battleId } = request.params as { id: string; battleId: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!(await assertAwake(request, reply, id))) return;
    if (!isLeader(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Ставку меняет капитан") });
    const b = await prisma.battle.findFirst({ where: { id: battleId, gameId: id, attackerId: m.team.id } });
    if (!b) return reply.code(404).send({ error: "not_found", message: err(request, "Испытание не найдено") });
    if (b.status !== "QUEUED") return reply.code(409).send({ error: "conflict", message: err(request, "Ставку можно менять, только пока вызов в очереди") });
    const body = declareBody.parse(request.body);
    const node = await prisma.mapNode.findUniqueOrThrow({ where: { gameId_key: { gameId: id, key: b.nodeKey } } });
    const st = await prisma.teamCityState.findUnique({ where: { teamId_nodeKey: { teamId: m.team.id, nodeKey: b.nodeKey } } });
    const min = minBidFor(node.defenseLevel, st?.attackPenalty ?? 0, await gameRules(id));
    if (body.bid < min) return reply.code(400).send({ error: "validation", message: err(request, "Минимальная ставка — {min} стихов", { min }) });
    const book = await loadBook(b.bookCode);
    const limit = book ? await answerCap(id, b.defenderId, b.bookCode, book.total) : null;
    const cap = limit ? limit.cap : null;
    if (limit && body.bid > limit.cap) return reply.code(400).send({ error: "validation", message: overCap(request, limit.cap, limit.members, book?.total ?? 0, limit.closed) });
    await prisma.battle.update({ where: { id: b.id }, data: { bid: body.bid, defenseCap: cap, sumMode: node.sumMode || body.bid >= (book?.total ?? Infinity) } });
    publish(id, { type: "battles", teamId: m.team.id });
    return { ok: true };
  });

  /** Капитан защитников выбирает последовательный отрывок обороны из всей книги (пока нет записей). */
  app.post("/api/games/:id/battles/:battleId/defense-passage", async (request, reply) => {
    const { id, battleId } = request.params as { id: string; battleId: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    if (!(await assertAwake(request, reply, id))) return;
    if (!isLeader(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Отрывок ответа выбирает капитан") });
    const b = await prisma.battle.findFirst({ where: { id: battleId, gameId: id, defenderId: m.team.id }, include: { entries: true } });
    if (!b) return reply.code(404).send({ error: "not_found", message: err(request, "Испытание не найдено") });
    if (b.status !== "DEFENSE") return reply.code(409).send({ error: "conflict", message: err(request, "Ответ ещё не начался или уже завершён") });
    if (b.entries.some((e) => e.side === "DEFENSE" && !e.carried)) return reply.code(409).send({ error: "conflict", message: err(request, "Отрывок нельзя менять: участники уже отметили стихи") });
    const body = passageBody.parse(request.body);
    const book = await loadBook(b.bookCode);
    if (!book) return reply.code(409).send({ error: "conflict", message: err(request, "Текст этой книги ещё не загружен") });
    const a = parseRef(body.from), z2 = parseRef(body.to);
    const s = a ? refToIndex(book, a) : null, e = z2 ? refToIndex(book, z2) : null;
    if (s === null || e === null || e < s) return reply.code(400).send({ error: "validation", message: err(request, "Укажите отрывок в пределах книги: от «глава:стих» до «глава:стих»") });
    await prisma.battle.update({ where: { id: b.id }, data: { defenseStart: s, defenseEnd: e } });
    publish(id, { type: "battles", teamId: m.team.id });
    return { ok: true, ref: formatRange(book, s, e), verses: e - s + 1 };
  });

  /** Участник отмечает выученные стихи (по индексам) и прикрепляет ссылку на видео. */
  app.post("/api/games/:id/battles/:battleId/entries", async (request, reply) => {
    const { id, battleId } = request.params as { id: string; battleId: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!(await assertAwake(request, reply, id))) return;
    await sweep(id);
    const b = await prisma.battle.findFirst({ where: { id: battleId, gameId: id }, include: { entries: true, allies: true } });
    if (!b) return reply.code(404).send({ error: "not_found", message: err(request, "Испытание не найдено") });
    const side = sideOf(b, m.team.id);
    if (!side) return reply.code(403).send({ error: "forbidden", message: err(request, "Ваша команда не участвует в этом испытании") });
    if (side === "ATTACK" && b.status !== "ATTACK") return reply.code(409).send({ error: "conflict", message: err(request, b.status === "QUEUED" ? "Вызов ещё в очереди" : "Вызов уже завершён") });
    if (side === "ATTACK" && b.attackDoneAt) return reply.code(409).send({ error: "conflict", message: err(request, "Вызов отправлен на проверку: добавлять стихи нельзя") });
    if (side === "DEFENSE" && b.status !== "DEFENSE") return reply.code(409).send({ error: "conflict", message: err(request, b.status === "ATTACK" ? "Ответ начнётся, когда вызов будет принят" : "Ответ уже завершён") });
    if (side === "DEFENSE" && b.defenseDoneAt) return reply.code(409).send({ error: "conflict", message: err(request, "Ответ отправлен на проверку: добавлять стихи нельзя") });
    if (side === "DEFENSE" && b.defenseDeadline && b.defenseDeadline.getTime() < Date.now()) return reply.code(409).send({ error: "conflict", message: err(request, "Время ответа вышло") });
    if (side === "DEFENSE" && (b.defenseStart == null || b.defenseEnd == null)) return reply.code(409).send({ error: "conflict", message: err(request, "Сначала капитан должен выбрать отрывок ответа") });
    const body = entryBody.parse(request.body);
    // Отметка за участника (решение владельца 07.11 по просьбе капитана: «утром напали, кто спит, кто на работе, кто в школе…
    // чтобы я сам загружал ссылки видео и отмечал»): капитан, заместитель или летописец отмечают стихи и прикрепляют видео
    // за участника своей команды; стихи засчитываются ему (вес по его роли), в записи пометка, кто отметил — как блок стены
    // за хранителя (05.11). Проверки «уже отмечено» и «сдано раньше» — по участнику, за которого отмечают.
    let target = { userId: request.user!.id, gameRole: m.gameRole as string | null }, byNote = "";
    if (body.forUserId && body.forUserId !== request.user!.id) {
      if (!(isLeader(m) || m.gameRole === "CHRONICLER")) return reply.code(403).send({ error: "forbidden", message: err(request, "Отметить стихи за другого участника может капитан, заместитель или летописец") });
      const other = await prisma.membership.findUnique({ where: { teamId_userId: { teamId: m.team.id, userId: body.forUserId } }, select: { userId: true, gameRole: true } });
      if (!other) return reply.code(404).send({ error: "not_found", message: err(request, "Такого участника нет в команде") });
      target = other; byNote = `Отметил(а) за участника: ${await nick(request.user!.id)}`;
    }
    const book = await loadBook(b.bookCode);
    if (!book) return reply.code(409).send({ error: "conflict", message: err(request, "Текст этой книги ещё не загружен") });
    const lo = side === "ATTACK" ? b.passageStart! : b.defenseStart!, hi = side === "ATTACK" ? b.passageEnd! : b.defenseEnd!;
    if (body.verses.some((v) => v < lo || v > hi)) return reply.code(400).send({ error: "validation", message: err(request, "Отмечать можно только стихи из отрывка {range}", { range: formatRange(book, lo, hi) }) });
    const mine = userVerses(b.entries, side, target.userId);
    // Стих сдаётся один раз (решение владельца 03.10): то, что участник уже сдал и что принято в прошлых испытаниях
    // этой книги, второй раз не засчитывается ни в вызове, ни в ответе.
    const learned = await learnedVerses(id, b.id, b.bookCode, target.userId, m.team.id);
    const fresh = body.verses.filter((v) => !mine.has(v) && !learned.has(v));
    if (fresh.length === 0) {
      if (body.verses.some((v) => learned.has(v) && !mine.has(v))) return reply.code(409).send({ error: "conflict", message: err(request, byNote ? "Эти стихи участник уже сдавал раньше: второй раз они не засчитываются" : "Эти стихи вы уже сдавали раньше: второй раз они не засчитываются") });
      return reply.code(409).send({ error: "conflict", message: err(request, byNote ? "Эти стихи у участника уже отмечены" : "Эти стихи вы уже отметили") });
    }
    // В вызове участник сдаёт не меньше двух стихов подряд (решение владельца 06.11): среди его стихов в этом вызове
    // (без возвращённых записей) вместе с новыми должен быть отрезок из двух соседних.
    if (side === "ATTACK") {
      const own = b.entries.filter((e) => e.side === "ATTACK" && e.userId === target.userId && e.status !== "REJECTED").flatMap((e) => Array.from({ length: e.endIdx - e.startIdx + 1 }, (_, i) => e.startIdx + i));
      if (!hasRun([...own, ...fresh], ATTACK_MIN_RUN)) return reply.code(400).send({ error: "validation", message: err(request, "В вызове участник сдаёт не меньше {n} стихов подряд: отметьте и соседний стих", { n: ATTACK_MIN_RUN }) });
    }
    const ranges = toRanges(fresh);
    // Воин (решение владельца 22.09): его стихи считаются вдвое — вес фиксируется на момент отметки.
    const weight = target.gameRole === "WARRIOR" ? 2 : 1;
    const note = byNote ? (body.note ? `${byNote}. ${body.note}` : byNote) : body.note;
    await prisma.battleEntry.createMany({ data: ranges.map((r) => ({ battleId: b.id, side, teamId: m.team.id, userId: target.userId, startIdx: r.start, endIdx: r.end, links: body.links, note, weight })) });
    const full = (await prisma.battle.findUniqueOrThrow({ where: { id: b.id }, include: { entries: true } })) as BattleWithEntries;
    publish(id, { type: "battles", teamId: m.team.id });
    publish(id, { type: "submissions" });
    // Письмо администратору на каждую отметку стиха отменено (решение владельца 18.09, A-13): сдача стороны приходит одним письмом.
    // sum — зачтённое стороной (у хранителей × множитель мира, 29.11); learned — настоящие стихи.
    return reply.code(201).send({ ok: true, added: fresh.length, sum: side === "DEFENSE" ? defenseScore(full, false) : sumVerses(full.entries, side, false), learned: sumVerses(full.entries, side, false) });
  });

  /**
   * Стихи участника команды в этом испытании и сданные им раньше (решение владельца 07.11): капитану, заместителю или
   * летописцу, когда они отмечают стихи за него, — чтобы в списке были видны уже отмеченные и «сдано раньше». О себе — любому.
   */
  app.get("/api/games/:id/battles/:battleId/verses-of/:userId", async (request, reply) => {
    const { id, battleId, userId } = request.params as { id: string; battleId: string; userId: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (userId !== request.user!.id && !(isLeader(m) || m.gameRole === "CHRONICLER")) return reply.code(403).send({ error: "forbidden", message: err(request, "Отметить стихи за другого участника может капитан, заместитель или летописец") });
    const other = await prisma.membership.findUnique({ where: { teamId_userId: { teamId: m.team.id, userId } }, select: { userId: true } });
    if (!other) return reply.code(404).send({ error: "not_found", message: err(request, "Такого участника нет в команде") });
    const b = await prisma.battle.findFirst({ where: { id: battleId, gameId: id }, include: { entries: true, allies: true } });
    if (!b) return reply.code(404).send({ error: "not_found", message: err(request, "Испытание не найдено") });
    const side = sideOf(b, m.team.id);
    if (!side) return reply.code(403).send({ error: "forbidden", message: err(request, "Ваша команда не участвует в этом испытании") });
    const mine = [...userVerses(b.entries, side, userId)];
    const learned = [...(await learnedVerses(id, b.id, b.bookCode, userId, m.team.id))].filter((v) => !mine.includes(v));
    return { mine, learned };
  });

  /** Убрать свою запись, пока она не проверена и сторона не отправлена. */
  app.delete("/api/games/:id/battles/:battleId/entries/:entryId", async (request, reply) => {
    const { id, battleId, entryId } = request.params as { id: string; battleId: string; entryId: string };
    // Только в команде, которая в игре, и только пока идёт ход своей стороны (17.11): иначе участник выбывшей команды
    // убирал бы свои непроверенные записи и в новой команде сдавал те же стихи заново.
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!(await assertAwake(request, reply, id))) return;
    const e = await prisma.battleEntry.findFirst({ where: { id: entryId, battleId, teamId: m.team.id }, include: { battle: true } });
    if (!e || e.battle.gameId !== id) return reply.code(404).send({ error: "not_found", message: err(request, "Запись не найдена") });
    if (e.battle.status !== e.side) return reply.code(409).send({ error: "conflict", message: err(request, e.side === "ATTACK" ? "Вызов уже завершён" : "Ответ уже завершён") });
    if (e.status === "APPROVED") return reply.code(409).send({ error: "conflict", message: err(request, "Принятую запись убрать нельзя") });
    if ((e.side === "ATTACK" && e.battle.attackDoneAt) || (e.side === "DEFENSE" && e.battle.defenseDoneAt)) return reply.code(409).send({ error: "conflict", message: err(request, e.side === "ATTACK" ? "Вызов уже отправлен на проверку" : "Ответ уже отправлен на проверку") });
    if (e.carried) return reply.code(409).send({ error: "conflict", message: err(request, "Зачтённую из прошлого испытания запись убрать нельзя") });
    if (e.userId !== request.user!.id && !isLeader(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Чужую запись может убрать только капитан") });
    await prisma.battleEntry.delete({ where: { id: e.id } });
    publish(id, { type: "battles", teamId: m.team.id });
    return { ok: true };
  });

  /** Капитан отправляет свою сторону на проверку админу. */
  app.post("/api/games/:id/battles/:battleId/submit", async (request, reply) => {
    const { id, battleId } = request.params as { id: string; battleId: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    if (!isLeader(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Отправить на проверку может только капитан") });
    await sweep(id);
    const b = await prisma.battle.findFirst({ where: { id: battleId, gameId: id }, include: { entries: true } });
    if (!b) return reply.code(404).send({ error: "not_found", message: err(request, "Испытание не найдено") });
    const side = b.attackerId === m.team.id ? "ATTACK" : b.defenderId === m.team.id ? "DEFENSE" : null;
    if (!side) return reply.code(403).send({ error: "forbidden", message: err(request, "Ваша команда не участвует в этом испытании") });
    // Ночью и в шторм на проверку не отправляют ничего. Утреннего окна для вызова больше нет (решение владельца 01.11):
    // атаку после одобрения капитан начинает сам, в любое время, кроме ночи и шторма.
    if (!(await assertAwake(request, reply, id))) return;
    const r = side === "ATTACK" ? await submitAttack(b) : await submitDefense(b);
    if (!r.ok) return reply.code(409).send({ error: "conflict", message: err(request, r.message, r.vars) });
    publish(id, { type: "battles", teamId: m.team.id });
    publish(id, { type: "submissions" });
    if ((await gameRules(id)).adminDigest === "instant") notifyAdmins(id, "{side} отправлен на проверку", "Команда «{team}» отправила {side} за город {book} на проверку. Проверьте записи в блоке «Испытания».", { side: side === "ATTACK" ? "вызов" : "ответ", team: m.team.name, book: b.bookCode });
    return { ok: true, status: r.battle.status };
  });

  /** Капитан претендентов начинает атаку после одобрения вызова (решение владельца 01.11): в любое время, кроме ночи и шторма. */
  app.post("/api/games/:id/battles/:battleId/attack", async (request, reply) => {
    const { id, battleId } = request.params as { id: string; battleId: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    if (!isLeader(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Начать испытание может только капитан") });
    if (!(await assertAwake(request, reply, id))) return;
    await sweep(id);
    const b = await prisma.battle.findFirst({ where: { id: battleId, gameId: id }, include: { entries: true } });
    if (!b) return reply.code(404).send({ error: "not_found", message: err(request, "Испытание не найдено") });
    if (b.attackerId !== m.team.id) return reply.code(403).send({ error: "forbidden", message: err(request, "Испытание начинают претенденты") });
    const r = await launchAttack(b);
    if (!r.ok) return reply.code(409).send({ error: "conflict", message: err(request, r.message) });
    publish(id, { type: "battles", teamId: m.team.id });
    publish(id, { type: "battles", teamId: b.defenderId });
    publish(id, { type: "cities" });
    return { ok: true, status: r.battle.status };
  });

  /** Капитан претендентов отменяет вызов на любом шаге нападения (решение владельца 01.11), без штрафа. */
  app.post("/api/games/:id/battles/:battleId/cancel", async (request, reply) => {
    const { id, battleId } = request.params as { id: string; battleId: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    if (!isLeader(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Отменить вызов может только капитан") });
    await sweep(id);
    const b = await prisma.battle.findFirst({ where: { id: battleId, gameId: id }, include: { entries: true } });
    if (!b) return reply.code(404).send({ error: "not_found", message: err(request, "Испытание не найдено") });
    if (b.attackerId !== m.team.id) return reply.code(403).send({ error: "forbidden", message: err(request, "Вызов отменяют претенденты") });
    const r = await cancelAttack(b);
    if (!r.ok) return reply.code(409).send({ error: "conflict", message: err(request, r.message) });
    publish(id, { type: "cities" });
    return { ok: true, status: r.battle.status };
  });

  /** Админ: все битвы игры с записями обеих сторон. */
  /**
   * Защитный союз (решение владельца 22.10): после нарушения мира (в игре от трёх команд) капитан, заместитель или посол
   * хранителей просит третью команду о помощи; та принимает или отказывает. Союзник учит стихи ответа вместе с хранителями.
   */
  app.post("/api/games/:id/battles/:battleId/allies", async (request, reply) => {
    const { id, battleId } = request.params as { id: string; battleId: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!isLeader(m) && m.gameRole !== "AMBASSADOR") return reply.code(403).send({ error: "forbidden", message: err(request, "О союзе просит капитан, заместитель или посол") });
    const body = z.object({ teamId: z.string().min(1) }).parse(request.body);
    const b = await prisma.battle.findFirst({ where: { id: battleId, gameId: id, defenderId: m.team.id }, include });
    if (!b) return reply.code(404).send({ error: "not_found", message: err(request, "Испытание не найдено") });
    if (!b.violation) return reply.code(409).send({ error: "conflict", message: err(request, "Союз возможен только в испытании, которым нарушен мир") });
    if (!["QUEUED", "ATTACK", "DEFENSE"].includes(b.status)) return reply.code(409).send({ error: "conflict", message: err(request, "Испытание уже завершено") });
    const alive = await aliveTeams(id);
    if (alive.length < 3) return reply.code(409).send({ error: "conflict", message: err(request, "В игре нет третьей команды") });
    const ally = alive.find((t) => t.id === body.teamId);
    if (!ally || ally.id === b.attackerId || ally.id === b.defenderId) return reply.code(409).send({ error: "conflict", message: err(request, "Эту команду позвать нельзя") });
    if (b.allies.some((a) => a.allyId === ally.id && a.status !== "DECLINED")) return reply.code(409).send({ error: "conflict", message: err(request, "Эта команда уже приглашена") });
    await prisma.defenseAlliance.upsert({ where: { battleId_allyId: { battleId: b.id, allyId: ally.id } }, create: { gameId: id, battleId: b.id, victimId: m.team.id, allyId: ally.id }, update: { status: "PROPOSED", decidedAt: null, createdAt: new Date() } });
    const vars = { team: m.team.name, other: ally.name, third: b.attacker.name, book: b.bookCode };
    journal(id, "ally_requested", { teamId: m.team.id, vars });
    journal(id, "ally_requested", { teamId: ally.id, vars });
    notifyTeam(id, ally.id, "просьба о защитном союзе от «{team}»", "Команда «{team}» просит вас о защитном союзе: команда «{third}» нарушила мир вызовом её городу {book}. Если вы согласитесь, ваши участники смогут учить стихи ответа вместе с хранителями. Принять или отклонить может капитан, заместитель или посол — в испытаниях.", vars);
    publish(id, { type: "battles", teamId: m.team.id });
    publish(id, { type: "battles", teamId: ally.id });
    return reply.code(201).send({ ok: true });
  });
  app.post("/api/games/:id/battles/:battleId/allies/:allianceId/:action", async (request, reply) => {
    const { id, battleId, allianceId, action } = request.params as { id: string; battleId: string; allianceId: string; action: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!isLeader(m) && m.gameRole !== "AMBASSADOR") return reply.code(403).send({ error: "forbidden", message: err(request, "Решение о союзе принимает капитан, заместитель или посол") });
    if (action !== "accept" && action !== "decline") return reply.code(404).send({ error: "not_found", message: err(request, "Действие не найдено") });
    const a = await prisma.defenseAlliance.findFirst({ where: { id: allianceId, battleId, gameId: id, allyId: m.team.id } });
    if (!a) return reply.code(404).send({ error: "not_found", message: err(request, "Просьба о союзе не найдена") });
    if (a.status !== "PROPOSED") return reply.code(409).send({ error: "conflict", message: err(request, "Просьба уже рассмотрена") });
    const b = await prisma.battle.findUniqueOrThrow({ where: { id: battleId }, include });
    if (!["QUEUED", "ATTACK", "DEFENSE"].includes(b.status)) return reply.code(409).send({ error: "conflict", message: err(request, "Испытание уже завершено") });
    await prisma.defenseAlliance.update({ where: { id: a.id }, data: { status: action === "accept" ? "ACTIVE" : "DECLINED", decidedAt: new Date() } });
    const vars = { team: m.team.name, other: b.defender.name, third: b.attacker.name, book: b.bookCode };
    if (action === "accept") {
      journal(id, "ally_joined", { everyone: true, teamId: m.team.id, vars });
      notifyTeam(id, b.defenderId, "союзник встал на защиту города {book}", "Команда «{team}» приняла защитный союз: её участники учат стихи ответа вместе с вами.", vars);
    } else {
      journal(id, "ally_declined", { teamId: b.defenderId, vars: { team: b.defender.name, other: m.team.name, book: b.bookCode } });
      notifyTeam(id, b.defenderId, "в защитном союзе отказано", "Команда «{team}» отказала в защитном союзе за город {book}.", vars);
    }
    publish(id, { type: "battles", teamId: m.team.id });
    publish(id, { type: "battles", teamId: b.defenderId });
    publish(id, { type: "battles", teamId: b.attackerId });
    return { ok: true };
  });

  app.get("/api/games/:id/battles", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await requireAdmin(request, reply, id))) return;
    await sweep(id);
    const battles = await prisma.battle.findMany({ where: { gameId: id }, orderBy: { declaredAt: "desc" }, include, take: 100 });
    const [users, rules] = await Promise.all([usersOf(battles), gameRules(id)]);
    return { battles: await Promise.all(battles.map((b) => view(b, users, null, null, rules))) };
  });

  /** Админ: одобрить или вернуть запись. */
  app.post("/api/games/:id/battles/:battleId/entries/:entryId/decide", async (request, reply) => {
    const { id, battleId, entryId } = request.params as { id: string; battleId: string; entryId: string };
    if (!(await requireAdmin(request, reply, id))) return;
    const e = await prisma.battleEntry.findFirst({ where: { id: entryId, battleId }, include: { battle: true } });
    if (!e || e.battle.gameId !== id) return reply.code(404).send({ error: "not_found", message: err(request, "Запись не найдена") });
    const body = decideBody.parse(request.body);
    await prisma.battleEntry.update({ where: { id: e.id }, data: { status: body.approve ? "APPROVED" : "REJECTED", adminComment: body.comment, decidedAt: new Date() } });
    let full = (await prisma.battle.findUniqueOrThrow({ where: { id: battleId }, include: { entries: true } })) as BattleWithEntries;
    if (!body.approve) full = await afterReject(full, e.side);
    else full = e.side === "ATTACK" ? await approveAttack(full) : await maybeRepel(full);
    publish(id, { type: "battles", teamId: e.teamId });
    publish(id, { type: "submissions" });
    // Возврат записи приходит тому, кто её отметил и прикрепил, вместе с причиной администратора (решение владельца 03.10); команде целиком письмо не идёт.
    if (!body.approve) notifyUser(id, e.userId, "ваша запись в испытании возвращена", "Админ вернул вашу запись ({side}){comment} Переснимите и прикрепите заново.", { side: e.side === "ATTACK" ? "вызов" : "ответ", comment: body.comment ? `: ${body.comment}` : "." });
    // Личная запись летописи (решение владельца 01.11): возврат виден тому, чья запись, с причиной администратора.
    if (!body.approve) { const book = await loadBook(e.battle.bookCode); journal(id, "trial_entry_returned", { personal: true, userId: e.userId, teamId: e.teamId, vars: { side: e.side === "ATTACK" ? "вызова" : "ответа", book: e.battle.bookCode, ref: book ? formatRange(book, e.startIdx, e.endIdx) : "", comment: body.comment ? `: ${body.comment}` : "" } }); }
    return { ok: true, status: full.status };
  });

  /**
   * «Время вышло» (решение владельца 05.11): команды выигрывали время на заучивание, сдавая нерабочую ссылку или подменяя
   * сообщение в Телеграме — пока запись лежит на проверке, стоп-часы стоят. Администратор закрывает ход стороны как
   * просроченный: претендентам — как сгоревший вызов (штраф к ставке), хранителям — как истёкшее время ответа (город
   * потерян; стена, если есть, ложится в ответ, как при обычном истечении). Записи стороны на проверке возвращаются с
   * комментарием администратора, он же уходит команде уведомлением. Делается через общий обход sweep: тот же путь,
   * что при настоящем истечении срока.
   */
  app.post("/api/games/:id/battles/:battleId/expire", async (request, reply) => {
    const { id, battleId } = request.params as { id: string; battleId: string };
    if (!(await requireAdmin(request, reply, id))) return;
    const body = expireBody.parse(request.body ?? {});
    const b = await prisma.battle.findFirst({ where: { id: battleId, gameId: id } });
    if (!b) return reply.code(404).send({ error: "not_found", message: err(request, "Испытание не найдено") });
    if (b.status !== "ATTACK" && b.status !== "DEFENSE") return reply.code(409).send({ error: "conflict", message: err(request, "Ход сейчас не идёт") });
    const now = new Date(), past = new Date(now.getTime() - 1000);
    const side = b.status, teamId = side === "ATTACK" ? b.attackerId : b.defenderId;
    await prisma.battleEntry.updateMany({ where: { battleId: b.id, side, status: "SUBMITTED" }, data: { status: "REJECTED", adminComment: body.comment || "Время вышло", decidedAt: now } });
    if (side === "ATTACK") await prisma.battle.update({ where: { id: b.id }, data: { attackDoneAt: null, attackApprovedAt: null, attackDeadline: past } });
    else await prisma.battle.update({ where: { id: b.id }, data: { defenseDoneAt: null, defenseBid: null, defenseDeadline: past } });
    await sweep(id);
    const after = await prisma.battle.findUniqueOrThrow({ where: { id: b.id } });
    notifyTeam(id, teamId, side === "ATTACK" ? "вызов городу {book}: время вышло" : "ответ города {book}: время вышло",
      body.comment ? "Администратор закрыл ваш ход как просроченный. Комментарий: {comment}" : "Администратор закрыл ваш ход как просроченный.", { book: b.bookCode, comment: body.comment });
    publish(id, { type: "submissions" });
    return { ok: true, status: after.status };
  });
}
