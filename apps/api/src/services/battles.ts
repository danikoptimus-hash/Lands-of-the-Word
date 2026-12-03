import { activeMsBetween, addAwakeMs, awakeMsBetween } from "@lotw/domain";
import { scheduleAwards } from "./awards.js";
import { prisma } from "../db.js";
import { publish } from "./events.js";
import { loadBook, randomPassage } from "./bible.js";
import { loadCityContent } from "./cities.js";
import { notifyTeam } from "./notify.js";
import { fmtDate, fmtDay, msg } from "./i18n.js";
import { FINISHED_MESSAGE } from "./gameOpen.js";
import { checkLastTeam, checkTimeLimits } from "./game.js";
import { expirePassages } from "../routes/diplomacy.js";
import { onCityOwned, returnStaleTasks } from "./teamMap.js";
import { layWallBeforeDeadline, wallOf } from "./wall.js";
import { answerCap } from "./learned.js";
import { setSettings } from "./gameSettings.js";
import { peaceDoublesDefense } from "./peace.js";
import { days, rulesOf, type Rules } from "./rules.js";
import { dueSieges, resolveSiege } from "./siege.js";
import { activeGameEnds, contestVoid, defeatOps, dueBeforeEnd } from "./defeat.js";
import { sinkDueWrecks } from "./wrecks.js";
import { BOOKS } from "@lotw/domain";

const bookName = (code: string) => BOOKS.find((b) => b.code === code)?.nameRu ?? code;
import type { Battle, BattleEntry, Prisma } from "@prisma/client";
import { journal, teamNames } from "./journal.js";
import { sweepDigests } from "./digest.js";

/**
 * Испытания городов (правила 2.8, 2.8.1, 2.9 документа; решения владельца 18.09 по экспертному заключению).
 * Ставка N — сколько стихов команда обещает выучить в сумме по участникам. Претендентам при старте выдаётся
 * случайный последовательный отрывок из min(N, стихов в книге); каждый участник отмечает выученные стихи и
 * прикрепляет ссылку на видео; считается СУММА по участникам (один человек 10 + другой 10 = 20).
 * Капитан отправляет вызов на проверку, когда сумма ≥ N; T = от старта до отправки минус время, пока
 * вызов лежал на проверке после возврата записи (стоп-часы). Вызов состоит ровно из N стихов: лишние
 * выученные стихи не считаются, хранители отвечают на N, уровень нового города = N.
 * После одобрения у хранителей ровно T: капитан выбирает последовательный отрывок из всей книги, участники
 * учат, сумма M ≥ N → отражено (ничья за хранителями), уровень = M. Выученные раньше стихи этой книги
 * хранителям засчитываются автоматически. Сгоревший вызов — штраф к минимальной ставке; сгоревшая команда
 * встаёт в очередь после всех, кто встал раньше. Закрепление — только после отбитого максимума (каждый
 * участник хранителей выучил всю книгу) и только на срок. Уровень защиты сам не убывает: усталость города отменена
 * (решение владельца 07.11: «отменяем удешевление»).
 */

export type BattleWithEntries = Battle & { entries: BattleEntry[] };

/** Правила игры, в которой идёт испытание. */
export async function gameRules(gameId: string): Promise<Rules> {
  const g = await prisma.game.findUnique({ where: { id: gameId }, select: { settings: true } });
  return rulesOf(g?.settings);
}

/** Шаг над уровнем защиты (решение владельца 04.10): следующий вызов городу — не меньше уровня + 5, одинаково для всех команд. */
export const LEVEL_STEP = 5;
/** Штраф за отмену вызова (решение владельца 03.11: «отмена испытания удорожала атаку на 5 стихов, а не на 1»): минимальная ставка команды на этот город растёт, как при сгоревшем вызове. */
export const CANCEL_PENALTY = 5;
/** В вызове участник сдаёт не меньше двух стихов подряд (решение владельца 06.11: «два стиха подряд, а не просто два»). */
export const ATTACK_MIN_RUN = 2;
/** Есть ли среди стихов отрезок из n подряд идущих. */
export function hasRun(verses: Iterable<number>, n: number): boolean {
  const set = new Set(verses);
  for (const v of set) { let k = 1; while (k < n && set.has(v + k)) k++; if (k >= n) return true; }
  return false;
}
/** Минимальная ставка команды на город: max(минимум + штраф за сгоревшие вызовы этой команды, уровень защиты + 5). */
export function minBidFor(defenseLevel: number, penalty: number, rules: Rules): number {
  return Math.max(rules.minBid + penalty, defenseLevel > 0 ? defenseLevel + LEVEL_STEP : 0);
}

/**
 * Разово при запуске (решение владельца 29.11, разбор): до 29.11 ×2 удваивал потребность хранителей, и при вызове им
 * писали «нужно вдвое больше стихов, чем ставка». Теперь каждый их стих считается за два — хранителям и претендентам
 * идущих вызовов с ×2 одно известие с верным числом. Один раз на партию — отметка settings.doubleNoticeAt, она ставится
 * всем идущим партиям, и тем, где таких вызовов нет. Вызовы, объявленные после первого запуска задачи (самая ранняя
 * отметка), уже получили верный текст при вызове — им известие не шлётся. Запускать после undoTermlessDoubling: вызовы,
 * где ×2 снят, сюда не попадают.
 */
export async function noticeDoubleRecount(log: { info: (o: object, msg: string) => void }, only?: string[]): Promise<number> {
  const now = new Date();
  // only — для тестов: партии общей базы, которые задача может трогать (при запуске сервера — все).
  const games = await prisma.game.findMany({ where: { status: "ACTIVE", ...(only ? { id: { in: only } } : {}) }, select: { id: true, settings: true } });
  const fresh = games.filter((g) => !(g.settings && typeof g.settings === "object" && "doubleNoticeAt" in (g.settings as object)));
  if (!fresh.length) return 0;
  const [first] = await prisma.$queryRaw<Array<{ at: string | null }>>`SELECT MIN("settings"->>'doubleNoticeAt') AS at FROM "Game" WHERE "settings" ? 'doubleNoticeAt'`;
  const cutoff = first?.at ? new Date(first.at) : now;
  const battles = await prisma.battle.findMany({ where: { gameId: { in: fresh.map((g) => g.id) }, status: { in: ["QUEUED", "ATTACK", "DEFENSE"] }, defenseFactor: { gt: 1 }, declaredAt: { lt: cutoff } }, include: { entries: true } });
  for (const g of fresh) await setSettings(g.id, { doubleNoticeAt: now.toISOString() });
  for (const b of battles) {
    // Ход ответа, ответ не отправлен, а зачтённого (как в submitDefense) уже хватает — отправить его должен капитан.
    const enough = b.status === "DEFENSE" && !b.defenseDoneAt && defenseScore(b, false) >= defenseNeed(b);
    if (enough) notifyTeam(b.gameId, b.defenderId, "защита города {book}: каждый ваш стих считается за два", "Счёт исправлен: каждый ваш стих в ответе за город {book} считается за два — стихов уже хватает. Капитану нужно отправить ответ до конца срока.", { book: b.bookCode });
    else notifyTeam(b.gameId, b.defenderId, "защита города {book}: каждый ваш стих считается за два", "Счёт исправлен: каждый ваш стих в ответе за город {book} считается за два, а не нужно вдвое больше ставки. Для ответа хватит стихов: {need}.", { book: b.bookCode, need: defenseNeedReal(b) });
    notifyTeam(b.gameId, b.attackerId, "защита города {book}: стихи хранителей считаются за два", "Счёт исправлен: стихи хранителей города {book} считаются за два.", { book: b.bookCode });
  }
  if (battles.length) log.info({ battles: battles.length }, "известие о счёте ×2 разослано");
  return battles.length;
}

/** Сумма выученных стихов по участникам стороны (внутри участника стих считается один раз; у воина — с весом 2, решение владельца 22.09). */
/**
 * Сколько зачтённых стихов нужно хранителям: ставка вызова. Предел ответа (решение владельца 31.10; стена с 01.11 —
 * services/wall.ts): больше физического максимума хранителей (участники × стихи книги) ответ не требует — максимум держит
 * город всегда. Множитель мира в потребность не входит: он умножает стихи хранителей (defenseScore).
 */
export const defenseNeed = (b: { bid: number; defenseCap?: number | null }) => Math.min(b.bid, b.defenseCap && b.defenseCap > 0 ? b.defenseCap : Infinity);
/**
 * Множитель стихов хранителей: нарушен мир на срок в игре из двух команд — каждый стих ответа считается за два
 * (решение владельца 22.10, уточнено 29.11: «Хранители учат 10 а считается за 20!!!!»). До 29.11 он по ошибке удваивал
 * потребность хранителей, а не их стихи.
 */
export const defenseMul = (b: { defenseFactor: number }) => Math.max(1, b.defenseFactor);
/** Зачтённая сумма ответа: настоящие стихи хранителей (с весом воина) × множитель мира. По ней — «хватает ли ответа». */
export const defenseScore = (b: { entries: BattleEntry[]; defenseFactor: number }, onlyApproved: boolean) => sumVerses(b.entries, "DEFENSE", onlyApproved) * defenseMul(b);
/**
 * Уровень города после отбитого вызова (решение владельца 04.10; с множителем мира — 29.11): без множителя — настоящие
 * стихи ответа M; с множителем — зачтённые, но не выше предела ответа − LEVEL_STEP (минимальная ставка следующего
 * вызова не выше предела ставки), не ниже M и не ниже прежнего уровня города (предел мог сузиться за время вызова).
 */
export const levelAfterRepel = (real: number, score: number, mul: number, cap: number, prev = 0): number => (mul > 1 ? Math.max(real, prev, Math.min(score, cap - LEVEL_STEP)) : real);
/** Сколько настоящих стихов нужно хранителям при множителе: потребность ÷ множитель, с округлением вверх. */
export const defenseNeedReal = (b: { bid: number; defenseFactor: number; defenseCap?: number | null }) => Math.ceil(defenseNeed(b) / defenseMul(b));

export function sumVerses(entries: BattleEntry[], side: "ATTACK" | "DEFENSE", onlyApproved: boolean): number {
  const byUser = new Map<string, { set: Set<number>; weight: number }>();
  for (const e of entries) {
    if (e.side !== side || e.status === "REJECTED" || (onlyApproved && e.status !== "APPROVED")) continue;
    const u = byUser.get(e.userId) ?? { set: new Set<number>(), weight: 1 };
    for (let i = e.startIdx; i <= e.endIdx; i++) u.set.add(i);
    u.weight = Math.max(u.weight, e.weight ?? 1);
    byUser.set(e.userId, u);
  }
  let sum = 0;
  for (const u of byUser.values()) sum += u.set.size * u.weight;
  return sum;
}

/** Стихи, которые участник уже отметил на этой стороне. */
export function userVerses(entries: BattleEntry[], side: "ATTACK" | "DEFENSE", userId: string): Set<number> {
  const set = new Set<number>();
  for (const e of entries) if (e.side === side && e.userId === userId && e.status !== "REJECTED") for (let i = e.startIdx; i <= e.endIdx; i++) set.add(i);
  return set;
}

/** Группирует отсортированные индексы стихов в последовательные диапазоны. */
export function toRanges(verses: number[]): Array<{ start: number; end: number }> {
  const sorted = [...new Set(verses)].sort((a, b) => a - b);
  const out: Array<{ start: number; end: number }> = [];
  for (const v of sorted) {
    const last = out[out.length - 1];
    if (last && last.end === v - 1) last.end = v; else out.push({ start: v, end: v });
  }
  return out;
}

async function nodeOf(gameId: string, nodeKey: string) {
  return prisma.mapNode.findUniqueOrThrow({ where: { gameId_key: { gameId, key: nodeKey } } });
}

/** Город закреплён (после отбитого максимума) до этой даты. */
export const isLocked = (node: { lockedUntil: Date | null }, now = Date.now()) => node.lockedUntil !== null && node.lockedUntil.getTime() > now;

/** Запуск вызова: только в этот момент выдаётся случайный отрывок и идёт срок вызова (после очереди — с её конца). */
export async function startAttack(battleId: string): Promise<BattleWithEntries> {
  const b = await prisma.battle.findUniqueOrThrow({ where: { id: battleId } });
  const game = await prisma.game.findUniqueOrThrow({ where: { id: b.gameId }, select: { settings: true } });
  const settings = (game.settings ?? {}) as { includeGenealogies?: boolean };
  const rules = rulesOf(game.settings);
  const book = await loadBook(b.bookCode);
  if (!book) throw new Error("Текст книги не загружен");
  const now = new Date();
  const len = Math.min(b.bid, book.total);
  const passage = randomPassage(book, len, settings.includeGenealogies ?? false) ?? randomPassage(book, len, true)!;
  return prisma.battle.update({
    where: { id: b.id },
    data: { status: "ATTACK", startedAt: now, attackDeadline: new Date(now.getTime() + days(rules.attackDays)), passageStart: passage.start, passageEnd: passage.end },
    include: { entries: true },
  });
}

/**
 * Порядок очереди: по ставке (больше — раньше), но вызов, объявленный после сгорания предыдущего вызова этой
 * команды этому городу, стоит после всех, кто встал в очередь раньше него (решение владельца 18.09).
 */
export function orderQueue<T extends { bid: number; declaredAt: Date; afterBurn: boolean }>(queued: T[]): T[] {
  const out = queued.filter((q) => !q.afterBurn).sort((a, b) => b.bid - a.bid || a.declaredAt.getTime() - b.declaredAt.getTime());
  const burns = queued.filter((q) => q.afterBurn).sort((a, b) => a.declaredAt.getTime() - b.declaredAt.getTime());
  for (const q of burns) {
    // После всех, кто встал в очередь раньше него.
    let pos = 0;
    for (let i = 0; i < out.length; i++) if (out[i]!.declaredAt.getTime() < q.declaredAt.getTime()) pos = i + 1;
    out.splice(pos, 0, q);
  }
  return out;
}

/** После завершения испытания: из очереди стартует следующий по порядку очереди (и не ниже новой минимальной ставки). */
export async function startNextFromQueue(gameId: string, nodeKey: string): Promise<void> {
  const active = await prisma.battle.count({ where: { gameId, nodeKey, status: { in: ["ATTACK", "DEFENSE"] } } });
  if (active > 0) return;
  const node = await nodeOf(gameId, nodeKey);
  const rules = await gameRules(gameId);
  if (isLocked(node)) {
    const queued = await prisma.battle.findMany({ where: { gameId, nodeKey, status: "QUEUED" } });
    await prisma.battle.updateMany({ where: { gameId, nodeKey, status: "QUEUED" }, data: { status: "CANCELLED", resolvedAt: new Date() } });
    for (const q of queued) {
      notifyTeam(gameId, q.attackerId, "вызов городу {book} отменён", (locale) => msg(locale, "Город закреплён до {date}: хранители отбились, выучив всю книгу каждым участником. Вызов из очереди отменён.", { date: fmtDay(node.lockedUntil!, locale) }), { book: node.bookCode ?? "" });
      journal(gameId, "trial_dropped", { teamId: q.attackerId, vars: { book: node.bookCode ?? "", why: "город закреплён до {date}", date: node.lockedUntil!.toLocaleDateString("ru-RU", { timeZone: rules.timeZone }) } });
    }
    return;
  }
  const owner = await prisma.teamCityState.findFirst({ where: { gameId, nodeKey, capturedAt: { not: null } } });
  const queued = orderQueue(await prisma.battle.findMany({ where: { gameId, nodeKey, status: "QUEUED" } }));
  for (const q of queued) {
    if (!owner || owner.teamId === q.attackerId) {
      await prisma.battle.update({ where: { id: q.id }, data: { status: "CANCELLED", resolvedAt: new Date() } });
      journal(gameId, "trial_dropped", { teamId: q.attackerId, vars: { book: node.bookCode ?? "", why: "город больше не у тех хранителей" } });
      continue;
    }
    const st = await prisma.teamCityState.findUnique({ where: { teamId_nodeKey: { teamId: q.attackerId, nodeKey } } });
    const min = minBidFor(node.defenseLevel, st?.attackPenalty ?? 0, rules);
    if (q.bid < min) {
      // Уровень защиты вырос выше ставки в очереди: атака отменяется (решение владельца).
      await prisma.battle.update({ where: { id: q.id }, data: { status: "CANCELLED", resolvedAt: new Date() } });
      notifyTeam(gameId, q.attackerId, "вызов городу {book} отменён", "Пока вы стояли в очереди, уровень испытания города вырос до {level}, а ваша ставка {bid} стала ниже минимальной ({min}). Вызов отменён; можно бросить вызов заново с большей ставкой.", { book: q.bookCode, level: node.defenseLevel, bid: q.bid, min });
      journal(gameId, "trial_dropped", { teamId: q.attackerId, vars: { book: q.bookCode, why: "ставка {bid} ниже новой минимальной {min}", bid: q.bid, min } });
      continue;
    }
    await prisma.battle.update({ where: { id: q.id }, data: { defenderId: owner.teamId } });
    const started = await startAttack(q.id);
    publish(gameId, { type: "battles", teamId: q.attackerId });
    publish(gameId, { type: "battles", teamId: owner.teamId });
    // Хранители о вызове не знают до одобрения записей (решение владельца 31.10): новость и письмо — только претендентам.
    { const [a, d] = await teamNames(q.attackerId, owner.teamId); journal(gameId, "trial_started", { everyone: false, teamId: q.attackerId, vars: { team: a, other: d, book: node.bookCode ?? "" } }); }
    notifyTeam(gameId, q.attackerId, "ваш вызов городу {book} начался", (locale) => msg(locale, "Очередь дошла до вас: отрывок выдан, срок вызова — до {date}.", { date: fmtDate(started.attackDeadline!, locale) }), { book: q.bookCode });
    return;
  }
  if (queued.length) publish(gameId, { type: "battles" });
}

/** Капитан претендентов отправляет вызов на проверку: сумма выученных ≥ N. T фиксируется этим моментом. */
export async function submitAttack(b: BattleWithEntries): Promise<{ ok: true; battle: BattleWithEntries } | { ok: false; message: string; vars?: Record<string, number> }> {
  if (b.status !== "ATTACK") return { ok: false, message: "Вызов сейчас не идёт" };
  if (b.attackDoneAt) return { ok: false, message: "Вызов уже отправлен на проверку" };
  const sum = sumVerses(b.entries, "ATTACK", false);
  if (sum < b.bid) return { ok: false, message: "Выучено {sum} из {need} стихов: не хватает {missing}", vars: { sum, need: b.bid, missing: b.bid - sum } };
  const upd = await prisma.battle.update({ where: { id: b.id }, data: { attackDoneAt: new Date() }, include: { entries: true } });
  journal(b.gameId, "trial_submitted", { teamId: b.attackerId, vars: { book: b.bookCode, verses: sum } });
  return { ok: true, battle: await approveAttack(upd) };
}

/** Капитан хранителей отправляет ответ на проверку до дедлайна: сумма ≥ ставки вызова. */
export async function submitDefense(b: BattleWithEntries): Promise<{ ok: true; battle: BattleWithEntries } | { ok: false; message: string; vars?: Record<string, number> }> {
  if (b.status !== "DEFENSE") return { ok: false, message: "Ответ сейчас не идёт" };
  if (b.defenseDoneAt) return { ok: false, message: "Ответ уже отправлен на проверку" };
  if (b.defenseDeadline && b.defenseDeadline.getTime() < Date.now()) return { ok: false, message: "Время ответа вышло" };
  const need = defenseNeed(b);
  const sum = defenseScore(b, false);
  // При множителе отказ говорит настоящими стихами, как экран (проверка снимков 29.11): сколько выучено и сколько
  // нужно выучить; без множителя числа те же, что были.
  const mul = defenseMul(b);
  const learned = sum / mul, needReal = Math.ceil(need / mul);
  if (sum < need) return { ok: false, message: "Выучено {sum} из {need} стихов: не хватает {missing}", vars: { sum: learned, need: needReal, missing: needReal - learned } };
  const upd = await prisma.battle.update({ where: { id: b.id }, data: { defenseDoneAt: new Date(), defenseBid: sum }, include: { entries: true } });
  // В летописи «{verses} стихов» — настоящие стихи (с весом воина), без множителя мира: удвоенное число не называется выученным.
  journal(b.gameId, "answer_submitted", { teamId: b.defenderId, vars: { book: b.bookCode, verses: sumVerses(b.entries, "DEFENSE", false) } });
  return { ok: true, battle: await maybeRepel(upd) };
}

/** Все записи стороны одобрены и сумма достаточна. */
function sideApproved(b: BattleWithEntries, side: "ATTACK" | "DEFENSE", need: number): boolean {
  const rows = b.entries.filter((e) => e.side === side && e.status !== "REJECTED");
  if (rows.length === 0 || rows.some((e) => e.status !== "APPROVED")) return false;
  return (side === "DEFENSE" ? defenseScore(b, true) : sumVerses(b.entries, side, true)) >= need;
}

/**
 * Выученные раньше стихи этой книги (одобренные записи команды в любых испытаниях, любой стороной) засчитываются
 * хранителям автоматически: записи копируются на сторону ответа как принятые (решение владельца 18.09).
 */
async function carryLearnedVerses(b: BattleWithEntries): Promise<BattleWithEntries> {
  const members = new Set((await prisma.membership.findMany({ where: { teamId: b.defenderId }, select: { userId: true } })).map((m) => m.userId));
  const past = await prisma.battleEntry.findMany({
    where: { teamId: b.defenderId, status: "APPROVED", carried: false, battle: { gameId: b.gameId, bookCode: b.bookCode, NOT: { id: b.id } } },
    select: { userId: true, startIdx: true, endIdx: true, links: true, weight: true },
  });
  const byUser = new Map<string, { verses: Set<number>; links: Set<string>; weight: number }>();
  for (const e of past) {
    if (!members.has(e.userId)) continue;
    const u = byUser.get(e.userId) ?? { verses: new Set<number>(), links: new Set<string>(), weight: 1 };
    for (let i = e.startIdx; i <= e.endIdx; i++) u.verses.add(i);
    for (const l of e.links) u.links.add(l);
    u.weight = Math.max(u.weight, e.weight);
    byUser.set(e.userId, u);
  }
  const rows: Prisma.BattleEntryCreateManyInput[] = [];
  for (const [userId, u] of byUser) {
    for (const r of toRanges([...u.verses])) rows.push({ battleId: b.id, side: "DEFENSE", teamId: b.defenderId, userId, startIdx: r.start, endIdx: r.end, links: [...u.links].slice(0, 20), weight: u.weight, note: "Зачтено из прошлого испытания", status: "APPROVED", carried: true, decidedAt: new Date() });
  }
  if (rows.length) await prisma.battleEntry.createMany({ data: rows });
  return prisma.battle.findUniqueOrThrow({ where: { id: b.id }, include: { entries: true } });
}

/**
 * Все записи вызова одобрены: вызов принят, но атака не начинается сама (решение владельца 01.11: «капитан должен нажать
 * кнопку атаковать в удобное для них время, и только тогда хранители узнают об атаке и у них запускается таймер»).
 * Стоп-часы: время проверки в срок вызова не входит; срок продолжает идти до нажатия «Атаковать» — не начатый за срок
 * вызов сгорает, как и не отправленный на проверку.
 */
export async function approveAttack(b: BattleWithEntries): Promise<BattleWithEntries> {
  if (b.status !== "ATTACK" || !b.attackDoneAt || !b.startedAt || b.attackApprovedAt || !sideApproved(b, "ATTACK", b.bid)) return b;
  const now = new Date();
  const pausedWall = Math.max(0, now.getTime() - b.attackDoneAt.getTime());
  const upd = await prisma.battle.update({ where: { id: b.id }, data: { attackApprovedAt: now, ...(b.attackDeadline ? { attackDeadline: new Date(b.attackDeadline.getTime() + pausedWall) } : {}) }, include: { entries: true } });
  publish(b.gameId, { type: "battles", teamId: b.attackerId });
  journal(b.gameId, "trial_approved", { teamId: b.attackerId, vars: { book: b.bookCode, verses: sumVerses(upd.entries, "ATTACK", true) } });
  notifyTeam(b.gameId, b.attackerId, "вызов городу {book} одобрен", (locale) => msg(locale, "Все записи приняты: {verses} стихов. Нажмите «Испытать», когда команде удобно (не ночью и не в шторм): с этого момента хранители узнают о вызове, и у них будет столько же времени, сколько ушло у вас. Испытать нужно до {deadline}, иначе вызов сгорит.", { verses: b.bid, deadline: upd.attackDeadline ? fmtDate(upd.attackDeadline, locale) : "" }), { book: b.bookCode });
  return upd;
}

/**
 * Капитан претендентов нажал «Испытать»: хранители узнают о вызове, идёт время ответа. T претендентов — по часам
 * (решение владельца 01.11, вечер: ночь считается, чтобы отрывок, взятый в 21:59, не давал ночь бесплатно; пауза — только
 * шторм) от выдачи отрывка до отправки на проверку минус стоп-часы. Хранителям — те же T, но дневным временем: ночью и в
 * шторм их таймер стоит (решение владельца 01.11, ночь: «они не заставляли атакующих нападать и учить ночью»).
 */
export async function launchAttack(b: BattleWithEntries): Promise<{ ok: true; battle: BattleWithEntries } | { ok: false; message: string }> {
  if (b.status !== "ATTACK" || !b.attackDoneAt || !b.startedAt) return { ok: false, message: "Вызов сейчас не идёт" };
  if (!b.attackApprovedAt) return { ok: false, message: "Вызов ещё не проверен администратором" };
  if (b.attackLaunchedAt) return { ok: false, message: "Испытание уже начато" };
  const rules = await gameRules(b.gameId);
  const now = new Date();
  const T = Math.max(rules.minAnswerSeconds * 1000, activeMsBetween(rules.timeZone, b.startedAt, b.attackDoneAt, rules.storms) - b.attackPausedMs);
  let upd = await prisma.battle.update({ where: { id: b.id }, data: { status: "DEFENSE", attackLaunchedAt: now, defenseDeadline: addAwakeMs(rules.timeZone, now, T, rules.storms) }, include: { entries: true } });
  // С этого момента о вызове узнают все (решение владельца 31.10): хранители — письмом ниже, остальные — новостью.
  { const [a, d] = await teamNames(b.attackerId, b.defenderId); journal(b.gameId, "trial_defense", { everyone: true, teamId: b.defenderId, vars: { team: a, other: d, book: b.bookCode } }); }
  upd = await carryLearnedVerses(upd);
  // Городская стена (решение владельца 01.11) ложится в ответ сама, но не сейчас, а за минуту до конца времени ответа
  // (решение владельца 02.11: «стена должна срабатывать только за минуту до конца таймера, а не в начале») — см. sweep().
  const wall = await wallOf(b.defenderId, b.nodeKey);
  publish(b.gameId, { type: "battles", teamId: b.defenderId });
  publish(b.gameId, { type: "battles", teamId: b.attackerId });
  const hours = Math.round(T / 360_000) / 10;
  const carried = defenseScore(upd, true);
  // При множителе главное число — сколько выучить (разбор 29.11): «…чтобы ответить на {verses}: каждый ваш стих считается за два — хватит {need}».
  const letter = defenseMul(b) > 1
    ? "Вызов одобрен. У вас {hours} ч (до {deadline}), чтобы ответить на ставку {verses}: каждый ваш стих считается за два — хватит стихов: {need}.{carried} Капитан выбирает отрывок из книги, участники отмечают выученные стихи и прикрепляют видео."
    : "Вызов одобрен: {verses} стихов. У вас {hours} ч (до {deadline}), чтобы выучить не меньше.{carried} Капитан выбирает отрывок из книги, участники отмечают выученные стихи и прикрепляют видео.";
  notifyTeam(b.gameId, b.defenderId, "пошло время ответа города {book}", (locale) => msg(locale, letter, { verses: b.bid, need: defenseNeedReal(b), hours, deadline: fmtDate(upd.defenseDeadline!, locale), carried: (carried ? msg(locale, " Уже зачтено: {n}.", { n: carried }) : "") + (wall.verses > 0 ? msg(locale, " Стена ({n} стихов) ляжет в ответ за минуту до конца времени.", { n: wall.verses }) : "") }), { book: b.bookCode });
  // Если зачтённых стихов уже хватает — ответ дан без единого нового стиха.
  if (carried >= defenseNeed(b)) {
    upd = await prisma.battle.update({ where: { id: b.id }, data: { defenseDoneAt: now, defenseBid: carried }, include: { entries: true } });
    upd = await maybeRepel(upd);
  }
  return { ok: true, battle: upd };
}

/**
 * Капитан претендентов отменяет вызов на любом шаге нападения — в очереди, пока учат, на проверке или после одобрения
 * до «Испытать» (решение владельца 01.11: «если передумал — отменить»; штраф сначала был +1 стих, затем владелец его
 * убрал: «убери санкции за отмену всё-таки», а 03.11 вернул: «отмена испытания удорожала атаку на 5 стихов, а не на 1» —
 * минимальная ставка команды на этот город растёт на CANCEL_PENALTY). Во время ответа хранителей отмены нет.
 */
export async function cancelAttack(b: BattleWithEntries): Promise<{ ok: true; battle: BattleWithEntries } | { ok: false; message: string }> {
  if (b.status !== "QUEUED" && b.status !== "ATTACK") return { ok: false, message: "Отменить можно только до начала ответа хранителей" };
  const now = new Date();
  const [upd] = await prisma.$transaction([
    prisma.battle.update({ where: { id: b.id }, data: { status: "CANCELLED", resolvedAt: now }, include: { entries: true } }),
    prisma.teamCityState.upsert({
      where: { teamId_nodeKey: { teamId: b.attackerId, nodeKey: b.nodeKey } },
      create: { gameId: b.gameId, teamId: b.attackerId, nodeKey: b.nodeKey, attackPenalty: CANCEL_PENALTY },
      update: { attackPenalty: { increment: CANCEL_PENALTY } },
    }),
  ]);
  const [node, st, rules] = await Promise.all([nodeOf(b.gameId, b.nodeKey), prisma.teamCityState.findUnique({ where: { teamId_nodeKey: { teamId: b.attackerId, nodeKey: b.nodeKey } }, select: { attackPenalty: true } }), gameRules(b.gameId)]);
  const next = minBidFor(node.defenseLevel, st?.attackPenalty ?? 0, rules);
  publish(b.gameId, { type: "battles", teamId: b.attackerId });
  publish(b.gameId, { type: "map", teamId: b.attackerId });
  // Хранители знали о вызове только при нарушении мира — им и сообщаем.
  const keepersKnew = b.violation || b.defenseFactor > 1;
  if (keepersKnew) publish(b.gameId, { type: "battles", teamId: b.defenderId });
  { const [a, d] = await teamNames(b.attackerId, b.defenderId); journal(b.gameId, "trial_cancelled", { everyone: keepersKnew, teamId: b.attackerId, vars: { team: a, other: d, book: b.bookCode } }); }
  notifyTeam(b.gameId, b.attackerId, "вызов городу {book} отменён", "Капитан отменил вызов. Штраф: минимальная ставка на этот город для вашей команды выросла на {penalty} — следующий вызов не меньше {next}.", { book: b.bookCode, penalty: CANCEL_PENALTY, next });
  if (keepersKnew) notifyTeam(b.gameId, b.defenderId, "вызов городу {book} отменён", "Претенденты отменили вызов вашему городу.", { book: b.bookCode });
  if (b.status === "ATTACK") await startNextFromQueue(b.gameId, b.nodeKey);
  return { ok: true, battle: upd };
}

/** Ответ отправлен в срок и весь одобрен с суммой ≥ ставки → вызов отражён. */
export async function maybeRepel(b: BattleWithEntries): Promise<BattleWithEntries> {
  if (b.status !== "DEFENSE" || !b.defenseDoneAt || !b.defenseDeadline) return b;
  if (b.defenseDoneAt.getTime() > b.defenseDeadline.getTime()) return b;
  const need = defenseNeed(b);
  if (!sideApproved(b, "DEFENSE", need)) return b;
  // Зачтённая сумма ответа (с множителем мира) — для «ответа» и писем; настоящая — для уровня и закрепления (ниже).
  const score = defenseScore(b, true);
  const M = sumVerses(b.entries, "DEFENSE", true);
  const now = new Date();
  // Закрепление — только при максимуме: каждый участник хранителей выучил всю книгу (решение владельца 18.09); стихи,
  // выученные участником в другой команде, в максимум не входят — сдать их снова он не может (17.11).
  const [book, rules] = await Promise.all([loadBook(b.bookCode), gameRules(b.gameId)]);
  const max = book ? (await answerCap(b.gameId, b.defenderId, b.bookCode, book.total)).cap : Infinity;
  const lockedUntil = b.sumMode && M >= max && rules.lockWeeks > 0 ? new Date(now.getTime() + days(7 * rules.lockWeeks)) : null;
  // Отбитый вызов (решение владельца 04.10): уровень защиты = M, следующий вызов городу — не меньше M + 5, одинаково
  // для всех команд; личного штрафа отбитой команде нет (штраф копится только за сгоревшие вызовы).
  // При множителе мира (29.11, «считается за 20» действует и на уровень): уровень — зачтённая сумма, но не выше
  // предела ответа − 5 (иначе минимальная ставка следующего вызова выше предела ставки и город не вызвать) и не ниже
  // настоящих стихов M и не ниже прежнего уровня города. Без множителя — M, как было.
  const prevLevel = (await prisma.mapNode.findUnique({ where: { gameId_key: { gameId: b.gameId, key: b.nodeKey } }, select: { defenseLevel: true } }))?.defenseLevel ?? 0;
  const level = levelAfterRepel(M, score, defenseMul(b), max, prevLevel);
  const prevPenalty = (await prisma.teamCityState.findUnique({ where: { teamId_nodeKey: { teamId: b.attackerId, nodeKey: b.nodeKey } }, select: { attackPenalty: true } }))?.attackPenalty ?? 0;
  const [upd] = await prisma.$transaction([
    prisma.battle.update({ where: { id: b.id }, data: { status: "REPELLED", defenseBid: score, resolvedAt: now }, include: { entries: true } }),
    prisma.mapNode.update({ where: { gameId_key: { gameId: b.gameId, key: b.nodeKey } }, data: { defenseLevel: level, ...(lockedUntil ? { lockedUntil, maxReachedAt: now } : {}) } }),
  ]);
  publish(b.gameId, { type: "battles" });
  scheduleAwards(b.gameId);
  publish(b.gameId, { type: "map" });
  { const [a, d] = await teamNames(b.attackerId, b.defenderId); journal(b.gameId, "trial_repelled", { everyone: true, teamId: b.defenderId, vars: { team: a, other: d, book: b.bookCode } }); }
  if (lockedUntil) journal(b.gameId, "city_locked", { everyone: true, teamId: b.defenderId, vars: { book: b.bookCode, date: lockedUntil.toLocaleDateString("ru-RU", { timeZone: rules.timeZone }) } });
  const doubled = defenseMul(b) > 1;
  notifyTeam(b.gameId, b.defenderId, "город {book} устоял", (locale) => msg(locale, doubled ? "Ответ одобрен: зачтено {m} против {need}. Город остаётся вашим, уровень испытания теперь {level}." : "Ответ одобрен: {m} стихов против {need}. Город остаётся вашим, уровень испытания теперь {level}.", { m: score, need, level }) + (lockedUntil ? msg(locale, " Каждый участник выучил всю книгу: город закреплён до {date}.", { date: fmtDay(lockedUntil, locale) }) : ""), { book: b.bookCode });
  notifyTeam(b.gameId, b.attackerId, "город {book} устоял", doubled ? "Хранителям зачтено {m} против вашей ставки {need}. Следующий вызов этому городу потребует не меньше {next}." : "Хранители ответили {m} стихами против ваших {need}. Следующий вызов этому городу потребует не меньше {next}.", { book: b.bookCode, m: score, need, next: minBidFor(level, prevPenalty, rules) });
  await startNextFromQueue(b.gameId, b.nodeKey);
  return upd;
}

/**
 * После возврата записи: отправка снимается, сторона добирает и отправляет заново. Стоп-часы (решение владельца
 * 18.09): время, пока сторона ждала проверки, не считается — дедлайн сдвигается на длительность проверки.
 */
export async function afterReject(b: BattleWithEntries, side: "ATTACK" | "DEFENSE"): Promise<BattleWithEntries> {
  const now = new Date();
  const { timeZone, storms } = await gameRules(b.gameId);
  if (side === "ATTACK" && b.status === "ATTACK" && b.attackDoneAt) {
    // Стоп-часы — по часам, без штормов (как и T); срок вызова (календарные дни) сдвигается на всё время проверки.
    // Если вызов уже был одобрен, но испытание не начато, одобрение снимается — сторона добирает и отправляет заново.
    const pausedAwake = activeMsBetween(timeZone, b.attackDoneAt, now, storms), pausedWall = Math.max(0, now.getTime() - b.attackDoneAt.getTime());
    return prisma.battle.update({ where: { id: b.id }, data: { attackDoneAt: null, attackApprovedAt: null, attackPausedMs: { increment: pausedAwake }, ...(b.attackDeadline ? { attackDeadline: new Date(b.attackDeadline.getTime() + pausedWall) } : {}) }, include: { entries: true } });
  }
  if (side === "DEFENSE" && b.status === "DEFENSE" && b.defenseDoneAt) {
    // Сколько дневного времени оставалось в момент отправки — столько же остаётся с момента возврата (с пробуждения, если возврат ночью или в шторм).
    const left = b.defenseDeadline ? awakeMsBetween(timeZone, b.defenseDoneAt, b.defenseDeadline, storms) : 0;
    return prisma.battle.update({ where: { id: b.id }, data: { defenseDoneAt: null, defenseBid: null, ...(b.defenseDeadline ? { defenseDeadline: addAwakeMs(timeZone, now, left, storms) } : {}) }, include: { entries: true } });
  }
  return b;
}

/** Город взят: смена владельца, уровень защиты = ставка; потеря столицы = поражение хранителей. */
export async function resolveWon(b: Battle): Promise<void> {
  const now = new Date();
  // Обход разбирает просроченное по порядку сроков: более раннее событие могло уже снять или закрыть этот вызов.
  const cur = await prisma.battle.findUnique({ where: { id: b.id }, select: { status: true, defenseDoneAt: true } });
  if (cur?.status !== "DEFENSE" || cur.defenseDoneAt) return;
  if (await contestVoid(b.gameId, b.attackerId, b.defenderId)) {
    await prisma.battle.updateMany({ where: { id: b.id, status: "DEFENSE" }, data: { status: "CANCELLED", resolvedAt: now } });
    publish(b.gameId, { type: "battles" });
    return;
  }
  const level = b.bid;
  const defenderState = await prisma.teamCityState.findUnique({ where: { teamId_nodeKey: { teamId: b.defenderId, nodeKey: b.nodeKey } } });
  const attackerState = await prisma.teamCityState.findUnique({ where: { teamId_nodeKey: { teamId: b.attackerId, nodeKey: b.nodeKey } } });
  const wasCapital = defenderState?.isCapital ?? false;
  const attackerHasCapital = (await prisma.teamCityState.count({ where: { teamId: b.attackerId, isCapital: true } })) > 0;
  const ops: Prisma.PrismaPromise<unknown>[] = [
    prisma.battle.update({ where: { id: b.id }, data: { status: "WON", resolvedAt: now } }),
    prisma.mapNode.update({ where: { gameId_key: { gameId: b.gameId, key: b.nodeKey } }, data: { defenseLevel: level, lockedUntil: null, maxReachedAt: null } }),
    prisma.teamCityState.updateMany({ where: { teamId: b.defenderId, nodeKey: b.nodeKey }, data: { capturedAt: null, isCapital: false, secondCapital: false } }),
    prisma.teamCityState.upsert({
      where: { teamId_nodeKey: { teamId: b.attackerId, nodeKey: b.nodeKey } },
      create: { gameId: b.gameId, teamId: b.attackerId, nodeKey: b.nodeKey, orderSolved: true, capturedAt: now, firstCapturedAt: now, isCapital: wasCapital || !attackerHasCapital, secondCapital: wasCapital && attackerHasCapital },
      update: { capturedAt: now, firstCapturedAt: attackerState?.firstCapturedAt ?? now, isCapital: wasCapital || !attackerHasCapital, secondCapital: wasCapital && attackerHasCapital },
    }),
    // Разрешения на проход, выданные прежним владельцем, со сменой владельца сбрасываются (решение владельца 18.09).
    prisma.passageRequest.updateMany({ where: { gameId: b.gameId, nodeKey: b.nodeKey, status: { in: ["APPROVED", "PENDING"] } }, data: { status: "REVOKED", decidedAt: now } }),
  ];
  if (wasCapital) {
    // Победа (решение владельца 08.11): над всеми городами команды, взявшей чужую столицу, до конца дня салют.
    ops.push(prisma.team.update({ where: { id: b.attackerId }, data: { triumphAt: now } }));
    // Хранители выбывают: их города пустеют, их испытания и осады сняты, дела возвращены (services/defeat.ts). Этот
    // вызов уже записан взятым первой операцией транзакции, отмена его не задевает.
    ops.push(...(await defeatOps(b.gameId, b.defenderId, b.nodeKey, now)));
  }
  await prisma.$transaction(ops);
  await onCityOwned(b.gameId, b.nodeKey, b.attackerId);
  publish(b.gameId, { type: "battles" });
  scheduleAwards(b.gameId);
  publish(b.gameId, { type: "map" });
  publish(b.gameId, { type: "cities" });
  publish(b.gameId, { type: "teams" });
  { const [a, d] = await teamNames(b.attackerId, b.defenderId); journal(b.gameId, "trial_won", { everyone: true, teamId: b.attackerId, vars: { team: a, other: d, book: b.bookCode } }); }
  notifyTeam(b.gameId, b.attackerId, "город {book} взят", wasCapital ? "Это была столица противника: команда противника выбыла, город стал вашей второй столицей." : "Город теперь ваш.", { book: b.bookCode });
  notifyTeam(b.gameId, b.defenderId, "город {book} потерян", wasCapital ? "Потеряна столица: команда выбывает из игры. Администратор переведёт участников в другие команды." : "Ответ не дан в срок. Город перешёл претендентам; его можно вернуть по тем же правилам.", { book: b.bookCode });
  await startNextFromQueue(b.gameId, b.nodeKey);
  if (wasCapital) await checkLastTeam(b.gameId);
}

/** Сгоревшие вызовы, просроченные ответы, возврат зависших дел. Вызывается по таймеру и перед чтением. */
/** За сколько до конца времени ответа стена ложится в ответ (решение владельца 02.11: «за минуту до конца таймера»). */
export const WALL_LEAD_MS = 60_000;
/**
 * Обход сроков: сгоревшие вызовы, просроченные ответы, осады, корабли, зависшие дела. Его запускают таймер раз в минуту
 * и экраны испытаний при открытии. Обходы идут строго по одному (ревизия скорости, этап 2): раньше несколько приложений,
 * открывших экран в одну секунду (после события так и бывает), запускали каждый свой обход, и каждый находил один и тот же
 * сгоревший вызов — штраф к ставке прибавлялся дважды, запись в летописи и уведомление дублировались.
 * Такой же обход, который ещё ждёт своей очереди, новый запрос не добавляет, а берёт его результат: он начнётся позже
 * запроса и увидит всё то же. Пачка запросов даёт один-два обхода вместо обхода на каждый.
 */
let sweepChain: Promise<void> = Promise.resolve();
const sweepQueued = new Map<string, Promise<void>>();
export function sweep(gameId?: string): Promise<void> {
  const key = gameId ?? "*";
  const waiting = sweepQueued.get(key);
  if (waiting) return waiting;
  const run = sweepChain.then(() => { sweepQueued.delete(key); return sweepNow(gameId); });
  sweepQueued.set(key, run);
  sweepChain = run.catch(() => {});
  return run;
}
/** Шаги обхода до проверки срока игры: проходы, сгоревшие вызовы, стена, просроченные ответы и осады. */
async function sweepDue(gameId: string | undefined, now: Date): Promise<void> {
  await expirePassages(gameId);
  // Конец каждой идущей игры (services/defeat.ts): что наступило позже него, обход не трогает — снимет завершение игры.
  const ends = await activeGameEnds(gameId);
  const inTime = (gameId: string, due: Date) => ends.has(gameId) && dueBeforeEnd(due, ends.get(gameId) ?? null, now);
  // Сгорает вызов, не отправленный на проверку за срок, и вызов, одобренный, но не начатый за срок (решение владельца 01.11); на проверке срок стоит.
  const burnt = await prisma.battle.findMany({ where: { ...(gameId ? { gameId } : {}), status: "ATTACK", attackDeadline: { lt: now }, OR: [{ attackDoneAt: null }, { attackApprovedAt: { not: null } }] } });
  for (const b of burnt) {
    if (!inTime(b.gameId, b.attackDeadline!)) continue;
    const rules = await gameRules(b.gameId);
    // Переход — только если вызов всё ещё сгорает (те же условия, что в выборке): пока шёл обход, его могли сдать на
    // проверку или закрыть; тогда штрафа нет. Переход и штраф — одной операцией: либо оба, либо ничего.
    const gone = await prisma.$transaction(async (tx) => {
      const r = await tx.battle.updateMany({ where: { id: b.id, status: "ATTACK", attackDeadline: { lt: now }, OR: [{ attackDoneAt: null }, { attackApprovedAt: { not: null } }] }, data: { status: "EXPIRED", resolvedAt: now } });
      if (r.count === 0) return false;
      await tx.teamCityState.upsert({
        where: { teamId_nodeKey: { teamId: b.attackerId, nodeKey: b.nodeKey } },
        create: { gameId: b.gameId, teamId: b.attackerId, nodeKey: b.nodeKey, attackPenalty: rules.burnPenalty },
        update: { attackPenalty: { increment: rules.burnPenalty } },
      });
      return true;
    });
    if (!gone) continue;
    publish(b.gameId, { type: "battles", teamId: b.attackerId });
    publish(b.gameId, { type: "battles", teamId: b.defenderId });
    publish(b.gameId, { type: "map", teamId: b.attackerId });
    publish(b.gameId, { type: "map", teamId: b.defenderId });
    { const [a, d] = await teamNames(b.attackerId, b.defenderId); journal(b.gameId, "trial_burnt", { everyone: false, teamId: b.attackerId, vars: { team: a, other: d, book: b.bookCode } }); }
    notifyTeam(b.gameId, b.attackerId, "вызов городу {book} не завершён", b.attackApprovedAt ? "Вызов был одобрен, но испытание не начато в срок. Штраф: минимальная ставка на этот город для вашей команды выросла на {penalty}." : "За {days} дней вызов не был отправлен на проверку. Штраф: минимальная ставка на этот город для вашей команды выросла на {penalty}.", { book: b.bookCode, days: rules.attackDays, penalty: rules.burnPenalty });
    await startNextFromQueue(b.gameId, b.nodeKey);
  }
  // Стена ложится в ответ за минуту до конца времени ответа (решение владельца 02.11), а не при «Испытать»: до этого
  // хранители отвечают сами; опоздавший обход кладёт стену и после срока, прежде чем признать город потерянным.
  const walls = await prisma.battle.findMany({ where: { ...(gameId ? { gameId } : {}), status: "DEFENSE", defenseDoneAt: null, wallAppliedAt: null, defenseDeadline: { lte: new Date(now.getTime() + WALL_LEAD_MS) } }, include: { entries: true } });
  for (const b of walls) if (inTime(b.gameId, new Date(b.defenseDeadline!.getTime() - WALL_LEAD_MS))) await layWallBeforeDeadline(b);
  // Город теряется, только если ответ просрочен не позже конца игры (services/defeat.ts, dueBeforeEnd); позже — вызов
  // снимет завершение игры по сроку. Просроченные ответы и осады разбираются вместе, по времени срока (третий круг
  // разбора, 26.11): при опоздавшем обходе победителя решает то, что случилось раньше, а не порядок строк в базе.
  const lost = (await prisma.battle.findMany({ where: { ...(gameId ? { gameId } : {}), status: "DEFENSE", defenseDeadline: { lt: now }, defenseDoneAt: null } })).filter((b) => inTime(b.gameId, b.defenseDeadline!));
  const due = [
    ...lost.map((b) => ({ at: b.defenseDeadline!.getTime(), run: () => resolveWon(b) })),
    ...(await dueSieges(gameId, now)).map((x) => ({ at: x.siege.endsAt.getTime(), run: () => resolveSiege(x, now) })),
  ].sort((x, y) => x.at - y.at);
  for (const x of due) await x.run();
}
async function sweepNow(gameId?: string): Promise<void> {
  const now = new Date();
  // Срок игры проверяется после разбора просроченного, но и тогда, когда шаг раньше упал (третий круг разбора, 26.11):
  // иначе одна ошибка каждую минуту не давала бы игре завершиться по сроку. Ошибка шага после этого идёт дальше, как раньше.
  try {
    await sweepDue(gameId, now);
  } finally {
    // Срок игры — после разбора просроченного (разбор празднования, 26.11): город, взятый до срока игры (ответ не дан,
    // осада кончилась), достаётся претендентам, и взятие последней столицы даёт празднование, а не конец по сроку.
    await checkTimeLimits(gameId);
  }
  await sinkDueWrecks(gameId, now);
  // Еженедельная летопись не рассылается (решение владельца 25.10: «у команд и так летопись ведётся»).
  if (!gameId) await sweepDigests(now);
  // Возврат зависших дел — по идущим играм. Усталости городов больше нет (решение владельца 07.11): уровень защиты
  // не убывает, если из города не делают дел; старые записи летописи city_fatigue остаются.
  const games = await prisma.game.findMany({ where: { ...(gameId ? { id: gameId } : {}), status: "ACTIVE" }, select: { id: true, settings: true } });
  for (const g of games) {
    const rules = rulesOf(g.settings);
    await returnStaleTasks(g.id, rules, now);
  }
}

/** Может ли команда бросить вызов этому городу, и какая минимальная ставка. */
export async function warOptions(gameId: string, teamId: string, nodeKey: string) {
  const node = await nodeOf(gameId, nodeKey);
  const [book, content, owner, state, team, mine, rules] = await Promise.all([
    loadBook(node.bookCode ?? ""),
    loadCityContent(node.bookCode ?? ""),
    prisma.teamCityState.findFirst({ where: { gameId, nodeKey, capturedAt: { not: null } }, include: { team: { select: { id: true, name: true, color: true, avatarId: true } } } }),
    prisma.teamCityState.findUnique({ where: { teamId_nodeKey: { teamId, nodeKey } } }),
    prisma.team.findUniqueOrThrow({ where: { id: teamId } }),
    prisma.battle.findFirst({ where: { gameId, nodeKey, attackerId: teamId, status: { in: ["QUEUED", "ATTACK", "DEFENSE"] } } }),
    gameRules(gameId),
  ]);
  const gameRow = await prisma.game.findUnique({ where: { id: gameId }, select: { victoryAt: true, status: true, deletedAt: true } });
  const celebrating = gameRow?.victoryAt != null;
  // Завершённая игра: вызова нет и кнопки нет (решение владельца 03.12, services/gameOpen.ts).
  const finished = gameRow?.status === "FINISHED" || gameRow?.deletedAt != null;
  const penalty = state?.attackPenalty ?? 0;
  const minBid = minBidFor(node.defenseLevel, penalty, rules);
  // Предел ответа (решение владельца 31.10): ставка не выше того, что хранители могут ответить, — участники × стихи книги.
  // Без стихов, которые участники хранителей выучили в другой команде (решение владельца 17.11) — services/learned.ts.
  const limit = owner && book ? await answerCap(gameId, owner.teamId, node.bookCode ?? "", book.total) : null;
  const ownerMembers = limit ? limit.members : owner ? await prisma.membership.count({ where: { teamId: owner.teamId } }) : null;
  const maxBid = limit ? limit.cap : null, maxBidClosed = limit?.closed ?? 0;
  const studied = Boolean(content && state?.orderSolved && content.tasks.every((_, i) => state!.doneTasks.includes(i)));
  const locked = isLocked(node);
  let reason: string | null = null;
  if (finished) reason = FINISHED_MESSAGE;
  else if (celebrating) reason = "Празднование победы: вызовов и осад больше нет";
  else if (node.ruined) reason = "Город опустел: его берут, решив задания, без ключа и без испытания";
  else if (!owner) reason = "Город свободен: его берут ключом из конверта, а не испытанием";
  else if (owner.teamId === teamId) reason = "Это ваш город";
  else if (team.status === "defeated") reason = "Ваша команда выбыла из игры";
  else if (locked) reason = "Город закреплён: хранители выучили всю книгу каждым участником. После срока закрепления город берётся осадой делами";
  else if (node.maxReachedAt) reason = "Хранители выучили всю книгу каждым участником: город берётся не стихами, а осадой делами";
  else if (!studied) reason = "Сначала решите задания всех районов";
  else if (!book) reason = "Текст этой книги ещё не загружен: бросить вызов нельзя";
  else if (mine) reason = mine.status === "QUEUED" ? "Ваш вызов уже в очереди" : "Ваш вызов этому городу уже идёт";
  // Мир не запрещает вызов (решение владельца 22.10), но нарушает его: интерфейс предупреждает.
  const peace = owner ? await prisma.peace.findFirst({ where: { gameId, status: "ACTIVE", OR: [{ fromId: teamId, toId: owner.teamId }, { fromId: owner.teamId, toId: teamId }], AND: [{ OR: [{ until: null }, { until: { gt: new Date() } }] }] }, select: { until: true, days: true } }) : null;
  // Чем кончится нарушение (как в вызове, routes/battles.ts): ×2 — только мир на срок в игре из двух команд
  // (решение владельца 29.11: мир без срока или до конца игры защиту не удваивает); союзника можно звать при трёх командах и больше.
  const alive = peace ? await prisma.team.count({ where: { gameId, NOT: { status: "defeated" } } }) : 0;
  const peaceInfo = peace ? { until: peace.until, days: peace.days, defenseFactor: alive <= 2 && peaceDoublesDefense(peace.days) ? 2 : 1, allyCall: alive >= 3 } : null;
  return { peace: peaceInfo, defenseLevel: node.defenseLevel, sumMode: node.sumMode, locked, lockedUntil: locked ? node.lockedUntil : null, maxed: node.maxReachedAt !== null, bookVerses: book?.total ?? null, penalty, minBid, maxBid, maxBidClosed, ownerMembers, attackDays: rules.attackDays, burnPenalty: rules.burnPenalty, cancelPenalty: CANCEL_PENALTY, canDeclare: reason === null, reason, owner: owner?.team ?? null };
}

void bookName;
