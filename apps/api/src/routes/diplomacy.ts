import type { FastifyInstance } from "fastify";
import { scheduleAwards } from "../services/awards.js";
import { z } from "zod";
import { prisma } from "../db.js";
import { assertAwake, assertTasksOpen } from "../services/daytime.js";
import { publish } from "../services/events.js";
import { defineView } from "../services/views.js";
import { requireUser } from "../auth.js";
import { isLeader, requireActiveMember, requireAdmin, requireMember } from "./teamMap.js";
import { ensureFrontier, isSeaKey } from "../services/teamMap.js";
import { days, rulesOf } from "../services/rules.js";
import { notifyTeam } from "../services/notify.js";
import { err, fmtDay, msg, toLocale } from "../services/i18n.js";
import { FINISHED_MESSAGE, gameClosed } from "../services/gameOpen.js";
import { loadBook, verseText, formatRange, parseDistrictRange } from "../services/bible.js";
import { chiasmHint, hintLimit, loadCityContent } from "../services/cities.js";
import { BOOKS, hexCorners, parseVertexKey, vertexHexes, vertexKey } from "@lotw/domain";
import { journal, teamNames } from "../services/journal.js";

const BOOK_BY_CODE = new Map(BOOKS.map((b) => [b.code, b]));
const teamSelect = { select: { id: true, name: true, color: true, avatarId: true } } as const;

/** Кто говорит от команды с другими командами: посол, если назначен, иначе капитан. */
/**
 * Кто говорит за команду с другими командами (запрос прохода и ответ на него): капитан, заместитель и посол.
 * Решение владельца 16.11 («дать капитану, заместителю и послу!»): раньше при назначенном после говорил только он, и
 * капитан не мог ни попросить проход, ни ответить на запрос. Так же давно устроен мир (routes/journal.ts). Обмен
 * городами остаётся делом послов (решение 04.10).
 */
async function canSpeak(teamId: string, userId: string): Promise<{ ok: boolean; why: string }> {
  const me = await prisma.membership.findUnique({ where: { teamId_userId: { teamId, userId } }, select: { role: true, gameRole: true } });
  if (!me) return { ok: false, why: "Вы не состоите в команде" };
  return isLeader(me) || me.gameRole === "AMBASSADOR" ? { ok: true, why: "" } : { ok: false, why: "С другими командами говорят капитан, заместитель и посол" };
}

const view = (r: { id: string; nodeKey: string; message: string; answer: string; status: string; createdAt: Date; expiresAt: Date; decidedAt: Date | null; requester: { id: string; name: string; color: string }; owner: { id: string; name: string; color: string } }, bookOf: Map<string, string>) =>
  ({ ...r, bookName: BOOK_BY_CODE.get(bookOf.get(r.nodeKey) ?? "")?.nameRu ?? "?" });

/** Просроченные запросы (3 дня без ответа) — отказ. */
export async function expirePassages(gameId?: string): Promise<void> {
  // Только идущие партии (решение владельца 03.12: в завершённой игре ничего не меняется и игрокам не уходят известия): раньше запрос
  // истекал и после конца — запись passage_expired и уведомление «можно запросить снова».
  const rows = await prisma.passageRequest.findMany({ where: { ...(gameId ? { gameId } : {}), status: "PENDING", expiresAt: { lt: new Date() }, requester: { game: { status: "ACTIVE" } } } });
  for (const r of rows) {
    await prisma.passageRequest.update({ where: { id: r.id }, data: { status: "EXPIRED", decidedAt: new Date() } });
    publish(r.gameId, { type: "map", teamId: r.requesterId });
    // Владельцу города тоже: у него входящий запрос иначе так и остаётся «ждёт ответа» (находка разбора событий 16.11).
    publish(r.gameId, { type: "map", teamId: r.ownerId });
    notifyTeam(r.gameId, r.requesterId, "проход не разрешён", "Владелец города не ответил на запрос прохода в срок: по правилам это отказ. Можно запросить снова.");
    const [rq, ow] = await teamNames(r.requesterId, r.ownerId);
    const book = (await bookOf(r.gameId, [r.nodeKey])).get(r.nodeKey) ?? "";
    for (const tid of [r.requesterId, r.ownerId]) journal(r.gameId, "passage_expired", { teamId: tid, vars: { team: rq, other: ow, book } });
  }
}

/**
 * Дипломатия (2.14 А): запрос прохода через чужой город, ответ владельца (отзыва нет — дал, значит дал; разрешение
 * сбрасывается со сменой владельца города: решение владельца 18.09); роли (2.15): разведчик, пророк; перенос столицы (2.9).
 */
/**
 * Текст подсказки пророка: стихи района задания (для группы — районов группы, для всей книги — первого района), не больше 60 стихов.
 * К хиазму — не текст, а одна зеркальная пара строк (`pair`, решение владельца 05.11): текст истории команда и так видит в районе;
 * `opened` — сколько пар команда уже получила, письмо несёт следующую.
 */
async function buildHint(gameId: string, nodeKey: string, i: number, opened: number): Promise<{ verses: string; text: string[]; pair?: NonNullable<ReturnType<typeof chiasmHint>> } | null> {
  const node = await prisma.mapNode.findUniqueOrThrow({ where: { gameId_key: { gameId, key: nodeKey } } });
  const [content, book] = await Promise.all([loadCityContent(node.bookCode ?? ""), loadBook(node.bookCode ?? "")]);
  const task = content?.tasks[i];
  if (!content || !task || !book) return null;
  // Районы подсказки: свой район; для группы — районы группы; для всей книги — первый район (направление, не вся книга).
  const idx = task.scope === "district" ? [i] : task.scope === "group" ? (task.groupDistricts ?? []).map((n) => n - 1) : [0];
  if (task.type === "chiasm") {
    const pair = chiasmHint(task, opened);
    return pair ? { verses: idx.map((di) => content.districts[di]?.verses ?? "").filter(Boolean).join("; "), text: [], pair } : null;
  }
  const HINT_MAX = 60;
  const text: string[] = [];
  let verses = "";
  let left = HINT_MAX;
  for (const di of idx) {
    const d = content.districts[di];
    if (!d) continue;
    verses = verses ? `${verses}; ${d.verses}` : d.verses;
    const range = parseDistrictRange(book, d.verses);
    if (!range || left <= 0) continue;
    const a = range.start, b = Math.min(range.end, range.start + left - 1);
    for (let k = a; k <= b; k++) text.push(`${formatRange(book, k, k)} ${verseText(book, k) ?? ""}`);
    left -= b - a + 1;
    if (b < range.end) text.push(`… (дальше до ${formatRange(book, range.end, range.end)} — читайте сами)`);
  }
  if (task.scope === "book") text.push("Задание по всей книге: пророк показывает начало, остальное — в самой книге.");
  return { verses, text };
}

async function bookOf(gameId: string, keys: string[]) {
  const nodes = await prisma.mapNode.findMany({ where: { gameId, key: { in: keys } }, select: { key: true, bookCode: true } });
  return new Map(nodes.map((n) => [n.key, n.bookCode ?? ""]));
}
/** Проходы команды — готовый ответ (services/views.ts); кто может говорить — отдельно, это зависит от участника. */
const passagesView = defineView("passages", { scope: "team", events: ["map", "cities", "teams", "battles", "peace"], compute: async (gameId, teamId) => {
  await expirePassages(gameId);
  const rows = await prisma.passageRequest.findMany({ where: { gameId, OR: [{ requesterId: teamId }, { ownerId: teamId }] }, orderBy: [{ createdAt: "desc" }, { id: "asc" }], include: { requester: teamSelect, owner: teamSelect }, take: 50 });
  const books = await bookOf(gameId, rows.map((r) => r.nodeKey));
  return { outgoing: rows.filter((r) => r.requesterId === teamId).map((r) => view(r, books)), incoming: rows.filter((r) => r.ownerId === teamId).map((r) => view(r, books)) };
} });

/** Открыт ли гекс у команды: открыт хотя бы один его угол (так же считается туман на карте команды). */
async function hexOpened(teamId: string, q: number, r: number): Promise<boolean> {
  return (await prisma.teamNodeState.count({ where: { teamId, nodeKey: { in: hexCorners({ q, r }).map(vertexKey) } } })) > 0;
}

export async function diplomacyRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("preHandler", requireUser);

  /** Запросы прохода моей команды: исходящие и входящие. */
  app.get("/api/games/:id/my-passages", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    const [lists, speak, closed] = await Promise.all([passagesView(id, m.team.id), canSpeak(m.team.id, request.user!.id), gameClosed(id)]);
    // Признаки «можно сделать» в завершённой игре ложные (решение владельца 03.12, services/gameOpen.ts): иначе на экране кнопки, которые отвечают отказом.
    if (closed) return { canSpeak: false, speakWhy: err(request, FINISHED_MESSAGE), ...lists };
    return { canSpeak: speak.ok, speakWhy: speak.ok ? null : err(request, speak.why), ...lists };
  });

  /** Запросить проход через чужой город. */
  app.post("/api/games/:id/my-city/:nodeKey/passage", async (request, reply) => {
    const { id, nodeKey } = request.params as { id: string; nodeKey: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!(await assertAwake(request, reply, id))) return;
    const rules = rulesOf((await prisma.game.findUniqueOrThrow({ where: { id }, select: { settings: true } })).settings);
    const speak = await canSpeak(m.team.id, request.user!.id);
    if (!speak.ok) return reply.code(403).send({ error: "forbidden", message: err(request, speak.why) });
    const reached = await prisma.teamNodeState.findUnique({ where: { teamId_nodeKey: { teamId: m.team.id, nodeKey } } });
    if (!reached) return reply.code(403).send({ error: "forbidden", message: err(request, "Ваша команда ещё не дошла до этого города") });
    const owner = await prisma.teamCityState.findFirst({ where: { gameId: id, nodeKey, capturedAt: { not: null } } });
    if (!owner || owner.teamId === m.team.id) return reply.code(409).send({ error: "conflict", message: err(request, "Город не принадлежит другой команде: проход свободен") });
    const existing = await prisma.passageRequest.findFirst({ where: { gameId: id, nodeKey, requesterId: m.team.id, status: { in: ["PENDING", "APPROVED"] } } });
    if (existing) return reply.code(409).send({ error: "conflict", message: existing.status === "APPROVED" ? err(request, "Проход уже разрешён") : err(request, "Запрос уже отправлен: ответ ждём до {date}", { date: fmtDay(existing.expiresAt, toLocale(request.user?.locale)) }) });
    const body = z.object({ message: z.string().trim().max(500).default("") }).parse(request.body ?? {});
    const r = await prisma.passageRequest.create({ data: { gameId: id, nodeKey, requesterId: m.team.id, ownerId: owner.teamId, message: body.message, expiresAt: new Date(Date.now() + days(rules.passageDays)) } });
    publish(id, { type: "map", teamId: owner.teamId });
    publish(id, { type: "map", teamId: m.team.id });
    const books = await bookOf(id, [nodeKey]);
    notifyTeam(id, owner.teamId, books.get(nodeKey) ? "запрос прохода через {book}" : "запрос прохода через ваш город", (locale) => msg(locale, "Команда «{team}» просит разрешить проход через ваш город.{message} На ответ {days} дн.; молчание — отказ. Разрешение отозвать нельзя.", { team: m.team.name, days: rules.passageDays, message: body.message ? msg(locale, " Сообщение: {message}", { message: body.message }) : "" }), { book: books.get(nodeKey) ?? "" });
    { const [ow] = await teamNames(owner.teamId); const pv = { team: m.team.name, other: ow, book: books.get(nodeKey) ?? "", message: body.message ? `: «${body.message}»` : "" }; journal(id, "passage_requested", { teamId: m.team.id, vars: pv }); journal(id, "passage_requested", { teamId: owner.teamId, vars: pv }); }
    return reply.code(201).send({ id: r.id, expiresAt: r.expiresAt });
  });

  /** Ответ владельца: разрешить или отказать. */
  app.post("/api/games/:id/passages/:reqId/decide", async (request, reply) => {
    const { id, reqId } = request.params as { id: string; reqId: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    const r = await prisma.passageRequest.findFirst({ where: { id: reqId, gameId: id, ownerId: m.team.id } });
    if (!r) return reply.code(404).send({ error: "not_found", message: err(request, "Запрос не найден") });
    const speak = await canSpeak(m.team.id, request.user!.id);
    if (!speak.ok) return reply.code(403).send({ error: "forbidden", message: err(request, speak.why) });
    if (r.status !== "PENDING") return reply.code(409).send({ error: "conflict", message: err(request, "Запрос уже рассмотрен") });
    const body = z.object({ approve: z.boolean(), answer: z.string().trim().max(500).default("") }).parse(request.body);
    await prisma.passageRequest.update({ where: { id: r.id }, data: { status: body.approve ? "APPROVED" : "DECLINED", answer: body.answer, decidedAt: new Date() } });
    if (body.approve) scheduleAwards(id);
    if (body.approve) await ensureFrontier(id, r.requesterId);
    const pbook = (await prisma.mapNode.findUnique({ where: { gameId_key: { gameId: id, key: r.nodeKey } }, select: { bookCode: true } }))?.bookCode ?? "";
    journal(id, body.approve ? "passage_granted" : "passage_denied", { teamId: r.requesterId, vars: { other: m.team.name, book: pbook } });
    { const [rq] = await teamNames(r.requesterId); journal(id, body.approve ? "passage_given" : "passage_refused", { teamId: m.team.id, vars: { team: rq, book: pbook } }); }
    publish(id, { type: "map", teamId: r.requesterId });
    publish(id, { type: "map", teamId: m.team.id });
    notifyTeam(id, r.requesterId, body.approve ? "проход разрешён" : "в проходе отказано", (locale) => msg(locale, "Команда «{team}» {verb} проход через свой город.{answer}", { team: m.team.name, verb: body.approve ? "разрешила" : "не разрешила", answer: body.answer ? msg(locale, " Ответ: {answer}", { answer: body.answer }) : "" }));
    return { ok: true };
  });

  /** Админ: все запросы прохода в игре. */
  app.get("/api/games/:id/passages", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!(await requireAdmin(request, reply, id))) return;
    const rows = await prisma.passageRequest.findMany({ where: { gameId: id }, orderBy: { createdAt: "desc" }, include: { requester: teamSelect, owner: teamSelect }, take: 100 });
    const books = await bookOf(id, rows.map((r) => r.nodeKey));
    return { passages: rows.map((r) => view(r, books)) };
  });

  /**
   * Метка команды на карте (решение владельца 22.09): любой участник ставит, видят все в команде; убрать может только автор (решение владельца 29.09).
   * Не больше 30. Решение владельца 29.09: метка стоит точно в месте нажатия (qf, rf — дробные координаты внутри гекса q, r),
   * на одном гексе может быть несколько меток; у метки виден автор.
   * Флажок «убрать, когда здесь откроются облака» (решение владельца 11.11): метка в тумане удаляется сама, когда её гекс
   * открывается (services/teamMap.ts, dropOpenedMarks). На уже открытом гексе флажок не имеет смысла и не сохраняется.
   */
  app.post("/api/games/:id/my-map/marks", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    const body = z.object({ q: z.number().int().min(-200).max(200), r: z.number().int().min(-200).max(200), qf: z.number().finite().optional(), rf: z.number().finite().optional(), note: z.string().trim().max(40).optional(), dropOnReveal: z.boolean().optional() }).parse(request.body);
    const qf = body.qf ?? body.q, rf = body.rf ?? body.r;
    if (Math.abs(qf - body.q) > 1 || Math.abs(rf - body.r) > 1) return reply.code(400).send({ error: "bad_request", message: err(request, "Точка метки не на своём гексе") });
    const hex = await prisma.mapHex.findFirst({ where: { gameId: id, q: body.q, r: body.r }, select: { id: true } });
    if (!hex) return reply.code(404).send({ error: "not_found", message: err(request, "Такого гекса на карте нет") });
    const count = await prisma.teamMark.count({ where: { teamId: m.team.id } });
    if (count >= 30) return reply.code(409).send({ error: "conflict", message: err(request, "У команды уже 30 меток: уберите ненужные") });
    const dropOnReveal = body.dropOnReveal === true && !(await hexOpened(m.team.id, body.q, body.r));
    const mark = await prisma.teamMark.create({
      data: { gameId: id, teamId: m.team.id, q: body.q, r: body.r, qf, rf, note: body.note ?? "", dropOnReveal, createdById: request.user!.id },
      select: { id: true, q: true, r: true, qf: true, rf: true, note: true, dropOnReveal: true },
    });
    publish(id, { type: "map", teamId: m.team.id });
    return reply.code(201).send({ mark });
  });
  app.delete("/api/games/:id/my-map/marks/:markId", async (request, reply) => {
    const { id, markId } = request.params as { id: string; markId: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    const mark = await prisma.teamMark.findFirst({ where: { id: markId, teamId: m.team.id } });
    if (!mark) return reply.code(404).send({ error: "not_found", message: err(request, "Метка не найдена") });
    // Убрать метку может только её автор (решение владельца 29.09).
    if (mark.createdById !== request.user!.id) return reply.code(403).send({ error: "forbidden", message: err(request, "Убрать метку может только тот, кто её поставил") });
    await prisma.teamMark.delete({ where: { id: mark.id } });
    publish(id, { type: "map", teamId: m.team.id });
    return { ok: true };
  });

  /** Подпись метки и флажок «убрать, когда откроются облака» меняет только её автор (решения владельца 16.10 и 11.11). */
  app.patch("/api/games/:id/my-map/marks/:markId", async (request, reply) => {
    const { id, markId } = request.params as { id: string; markId: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    const body = z.object({ note: z.string().trim().max(40), dropOnReveal: z.boolean().optional() }).parse(request.body);
    const mark = await prisma.teamMark.findFirst({ where: { id: markId, teamId: m.team.id } });
    if (!mark) return reply.code(404).send({ error: "not_found", message: err(request, "Метка не найдена") });
    if (mark.createdById !== request.user!.id) return reply.code(403).send({ error: "forbidden", message: err(request, "Изменить метку может только тот, кто её поставил") });
    const dropOnReveal = body.dropOnReveal === undefined ? undefined : body.dropOnReveal && !(await hexOpened(m.team.id, mark.q, mark.r));
    const updated = await prisma.teamMark.update({ where: { id: mark.id }, data: { note: body.note, dropOnReveal }, select: { id: true, q: true, r: true, qf: true, rf: true, note: true, dropOnReveal: true } });
    publish(id, { type: "map", teamId: m.team.id });
    return { mark: updated };
  });

  /**
   * Разведчик: раз в неделю заглянуть в туман — город там или развилка. Разведать можно любой ещё не открытый
   * перекрёсток на краю тумана — угол освещённого гекса, даже если стороны с делом к нему нет (решение владельца 02.10).
   */
  app.post("/api/games/:id/my-map/peek", async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await requireMember(request, reply, id);
    if (!m) return;
    if (!(await assertAwake(request, reply, id))) return;
    if (m.gameRole !== "SCOUT") return reply.code(403).send({ error: "forbidden", message: err(request, "Разведать перекрёсток может только разведчик команды") });
    const body = z.object({ nodeKey: z.string().min(3).max(40) }).parse(request.body);
    const revealed = new Set((await prisma.teamNodeState.findMany({ where: { teamId: m.team.id }, select: { nodeKey: true } })).map((n) => n.nodeKey));
    if (revealed.has(body.nodeKey)) return reply.code(409).send({ error: "conflict", message: err(request, "Этот перекрёсток уже открыт") });
    const node = isSeaKey(body.nodeKey) ? null : await prisma.mapNode.findUnique({ where: { gameId_key: { gameId: id, key: body.nodeKey } } });
    if (!node) return reply.code(404).send({ error: "not_found", message: err(request, "Перекрёсток не найден") });
    // Угол освещённого гекса: хотя бы один из трёх гексов вокруг узла есть на карте и имеет открытый командой угол.
    const around = await prisma.mapHex.findMany({ where: { gameId: id, OR: vertexHexes(parseVertexKey(body.nodeKey)).map((h) => ({ q: h.q, r: h.r })) }, select: { q: true, r: true, terrain: true, rotation: true } });
    const frontier = around.some((h) => hexCorners(h).some((c) => revealed.has(vertexKey(c))));
    if (!frontier) return reply.code(400).send({ error: "validation", message: err(request, "Разведать можно только перекрёсток на краю тумана") });
    const rules = rulesOf((await prisma.game.findUniqueOrThrow({ where: { id }, select: { settings: true } })).settings);
    // Лимит — на каждого разведчика, не на команду (решение владельца 22.10: капитан назначил нескольких разведчиков,
    // один разведал — остальным разведка закрылась).
    if (m.peekedAt && Date.now() - m.peekedAt.getTime() < days(rules.roleCooldownDays)) {
      const next = new Date(m.peekedAt.getTime() + days(rules.roleCooldownDays));
      return reply.code(429).send({ error: "cooldown", message: err(request, "Разведка доступна раз в неделю: следующая — {date}", { date: fmtDay(next, toLocale(request.user?.locale)) }) });
    }
    await prisma.$transaction([
      prisma.teamPeek.upsert({ where: { teamId_nodeKey: { teamId: m.team.id, nodeKey: body.nodeKey } }, create: { teamId: m.team.id, nodeKey: body.nodeKey }, update: {} }),
      prisma.membership.update({ where: { teamId_userId: { teamId: m.team.id, userId: request.user!.id } }, data: { peekedAt: new Date() } }),
    ]);
    publish(id, { type: "map", teamId: m.team.id });
    scheduleAwards(id);
    // Что там: карта на пять секунд раздвигает туман и показывает город с названием или пустой перекрёсток (решение владельца 29.10).
    // Местность трёх гексов вокруг перекрёстка: под раздвинутым туманом рисуется настоящая земля, а не серая заглушка
    // (замечание владельца 29.10). В обычном ответе карты у гексов в тумане местности нет — она остаётся скрытой.
    return { kind: node.kind, bookCode: node.bookCode, cityType: node.cityType, hexes: around.map((h) => ({ q: h.q, r: h.r, terrain: h.terrain, rotation: h.rotation })) };
  });

  /** Пророк: раз в неделю открыть подсказку к любому заданию города — текст стихов района (или районов группы), к хиазму — новая пара строк на каждую свечу. Показывается один раз, только пророку. */
  app.post("/api/games/:id/my-city/:nodeKey/hint", async (request, reply) => {
    const { id, nodeKey } = request.params as { id: string; nodeKey: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!(await assertTasksOpen(request, reply, id))) return;
    if (m.gameRole !== "PROPHET") return reply.code(403).send({ error: "forbidden", message: err(request, "Подсказку открывает только пророк команды") });
    const body = z.object({ index: z.number().int().min(0) }).parse(request.body);
    const state = await prisma.teamCityState.findUnique({ where: { teamId_nodeKey: { teamId: m.team.id, nodeKey } } });
    if (!state?.orderSolved) return reply.code(409).send({ error: "conflict", message: err(request, "Сначала расставьте районы по порядку") });
    const node0 = await prisma.mapNode.findUniqueOrThrow({ where: { gameId_key: { gameId: id, key: nodeKey } } });
    const content0 = await loadCityContent(node0.bookCode ?? "");
    const task0 = content0?.tasks[body.index];
    if (!task0) return reply.code(404).send({ error: "not_found", message: err(request, "Задание не найдено") });
    // Сколько писем к заданию уже открыто: номер задания лежит в hintTasks столько раз (к хиазму — по паре на свечу, 05.11).
    const opened = state.hintTasks.filter((x) => x === body.index).length;
    if (opened >= hintLimit(task0)) return reply.code(409).send({ error: "conflict", message: err(request, task0.type === "chiasm" ? "Все пары этого хиазма уже открыты" : "Подсказка к этому заданию уже открыта") });
    const rules = rulesOf((await prisma.game.findUniqueOrThrow({ where: { id }, select: { settings: true } })).settings);
    // Лимит — на каждого пророка, не на команду (решение владельца 22.10, как у разведчиков).
    if (m.hintedAt && Date.now() - m.hintedAt.getTime() < days(rules.roleCooldownDays)) {
      const next = new Date(m.hintedAt.getTime() + days(rules.roleCooldownDays));
      return reply.code(429).send({ error: "cooldown", message: err(request, "Подсказка доступна раз в неделю: следующая — {date}", { date: fmtDay(next, toLocale(request.user?.locale)) }) });
    }
    // Подсказка показывается один раз (решение владельца 22.09): текст уходит в ответе и нигде больше не отдаётся.
    const hint = await buildHint(id, nodeKey, body.index, opened);
    if (!hint) return reply.code(404).send({ error: "not_found", message: err(request, "Задание не найдено") });
    await prisma.$transaction([
      prisma.teamCityState.update({ where: { id: state.id }, data: { hintTasks: { push: body.index } } }),
      prisma.membership.update({ where: { teamId_userId: { teamId: m.team.id, userId: request.user!.id } }, data: { hintedAt: new Date() } }),
    ]);
    publish(id, { type: "cities", teamId: m.team.id });
    return { ok: true, verses: hint.verses, text: hint.text, pair: hint.pair ?? null };
  });

  /** Капитан переносит столицу на другой свой город: один раз за игру, тайно, но не пока на столицу брошен вызов (решение владельца 18.09). Вторую столицу переносить нельзя. */
  app.post("/api/games/:id/my-city/:nodeKey/make-capital", async (request, reply) => {
    const { id, nodeKey } = request.params as { id: string; nodeKey: string };
    const m = await requireActiveMember(request, reply, id);
    if (!m) return;
    if (!isLeader(m)) return reply.code(403).send({ error: "forbidden", message: err(request, "Перенести столицу может только капитан") });
    if (m.team.capitalMovedAt) return reply.code(409).send({ error: "conflict", message: err(request, "Столицу можно перенести только один раз за игру, и это уже сделано") });
    const target = await prisma.teamCityState.findUnique({ where: { teamId_nodeKey: { teamId: m.team.id, nodeKey } } });
    if (!target?.capturedAt) return reply.code(409).send({ error: "conflict", message: err(request, "Это не ваш город") });
    if (target.isCapital) return reply.code(409).send({ error: "conflict", message: err(request, "Это уже столица") });
    const capital = await prisma.teamCityState.findFirst({ where: { teamId: m.team.id, isCapital: true, secondCapital: false } });
    if (!capital) return reply.code(409).send({ error: "conflict", message: err(request, "У команды нет столицы: переносить нечего") });
    const underAttack = await prisma.battle.count({ where: { gameId: id, nodeKey: capital.nodeKey, defenderId: m.team.id, status: { in: ["QUEUED", "ATTACK", "DEFENSE"] } } });
    if (underAttack > 0) return reply.code(409).send({ error: "conflict", message: err(request, "На столицу брошен вызов: сейчас не время для переезда") });
    await prisma.$transaction([
      prisma.teamCityState.update({ where: { id: capital.id }, data: { isCapital: false } }),
      prisma.teamCityState.update({ where: { id: target.id }, data: { isCapital: true } }),
      prisma.team.update({ where: { id: m.team.id }, data: { capitalMovedAt: new Date() } }),
    ]);
    journal(id, "capital_moved", { teamId: m.team.id, userId: request.user!.id });
    // Столицу видят все (карта, открытый лист города у другой команды): оба события общие.
    publish(id, { type: "cities" });
    publish(id, { type: "map" });
    return { ok: true };
  });

  /** Текст подсказки пророка: район задания; для задания по группе — районы группы; по всей книге — начало книги. Видит только пророк. */
}
