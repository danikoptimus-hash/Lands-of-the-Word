import { prisma } from "../db.js";
import { publish } from "./events.js";
import { notifyTeam } from "./notify.js";
import { journal } from "./journal.js";

/**
 * Мир между командами (решение владельца 18.09, B-12): команда предлагает мир, другая принимает; пока мир действует,
 * команды не бросают вызов городам друг друга и не объявляют осад.
 * С 22.10 (решение владельца) мир заключается на срок — целое число дней, 1–365 («до конца игры» исключён в тот же
 * день; 29.11: «чтобы такой функции заключить навсегда не было, только на время»). Пока срок не вышел, расторгнуть мир
 * нельзя; вызов при мире его нарушает (решение 22.10, violatePeace ниже). По истечении срока мир кончается сам, с
 * новостью для всех команд. Миры без срока (days = null) и до конца игры (days = 0) — только старые записи: первые
 * расторгаются, вторые нет; защиту ×2 при нарушении не дают ни те ни другие (29.11).
 */

const DAY = 86_400_000;
/** Текст срока для записей и уведомлений: шаблон с {date} заполняется теми же переменными. */
const termOf = (days: number | null, until: Date | null): { term: string; date: string } =>
  days === null ? { term: "", date: "" } : days === 0 ? { term: " до конца игры", date: "" } : { term: " до {date}", date: (until ?? new Date()).toLocaleDateString("ru-RU") };

export async function peaceBetween(gameId: string, a: string, b: string): Promise<boolean> {
  const n = await prisma.peace.count({ where: { gameId, status: "ACTIVE", OR: [{ fromId: a, toId: b }, { fromId: b, toId: a }], AND: [{ OR: [{ until: null }, { until: { gt: new Date() } }] }] } });
  return n > 0;
}

/** Срочные миры, чей срок вышел, кончаются сами: новость всем командам, уведомление обеим сторонам. */
export async function expirePeaces(gameId?: string): Promise<number> {
  // Только идущие партии (решение владельца 03.12: в завершённой игре ничего не меняется): раньше обход кончал мир
  // и в завершённой партии — с записью летописи и уведомлениями её командам.
  const rows = await prisma.peace.findMany({ where: { ...(gameId ? { gameId } : {}), status: "ACTIVE", until: { lte: new Date() }, game: { status: "ACTIVE" } }, include: { from: { select: { name: true } }, to: { select: { name: true } } } });
  for (const p of rows) {
    await prisma.peace.update({ where: { id: p.id }, data: { status: "ENDED", endedAt: p.until } });
    journal(p.gameId, "peace_ended", { everyone: true, teamId: p.fromId, vars: { team: p.from.name, other: p.to.name } });
    notifyTeam(p.gameId, p.fromId, "срок мира вышел", "Срок мира с командой «{team}» вышел: вызовы и осады снова возможны.", { team: p.to.name });
    notifyTeam(p.gameId, p.toId, "срок мира вышел", "Срок мира с командой «{team}» вышел: вызовы и осады снова возможны.", { team: p.from.name });
    publish(p.gameId, { type: "peace" });
  }
  return rows.length;
}

/** Мир глазами команды: все команды игры с состоянием отношений. */
export async function peaceView(gameId: string, teamId: string) {
  await expirePeaces(gameId);
  const [teams, rows] = await Promise.all([
    prisma.team.findMany({ where: { gameId, NOT: { id: teamId } }, select: { id: true, name: true, color: true, avatarId: true, status: true }, orderBy: { index: "asc" } }),
    prisma.peace.findMany({ where: { gameId, status: { in: ["PROPOSED", "ACTIVE"] }, OR: [{ fromId: teamId }, { toId: teamId }] }, orderBy: { createdAt: "desc" } }),
  ]);
  return teams.map((t) => {
    const p = rows.find((r) => (r.fromId === t.id && r.toId === teamId) || (r.fromId === teamId && r.toId === t.id));
    const state = !p ? "none" : p.status === "ACTIVE" ? "peace" : p.fromId === teamId ? "offered" : "incoming";
    // days: срок предложения или мира (0 — до конца игры, null — старый мир без срока); until — когда кончится; breakable — можно ли расторгнуть.
    return { team: t, state, peaceId: p?.id ?? null, since: p?.decidedAt ?? p?.createdAt ?? null, days: p?.days ?? null, until: p?.until ?? null, breakable: Boolean(p && p.status === "ACTIVE" && p.days === null) };
  });
}

/** Срок мира — целое число дней от одного (решение владельца 22.10; «до конца игры» исключён в тот же день, без срока — 29.11). */
const hasTerm = (days: number | null | undefined): days is number => typeof days === "number" && Number.isInteger(days) && days >= 1;

type Result = { ok: true } | { ok: false; message: string; vars?: Record<string, string | number> };

export async function proposePeace(gameId: string, fromId: string, toId: string, days: number): Promise<Result> {
  if (fromId === toId) return { ok: false, message: "Нельзя предложить мир своей команде" };
  // Мир — только на срок (решение владельца 29.11: «проверить, чтобы такой функции заключить навсегда не было, только на время»).
  if (!hasTerm(days)) return { ok: false, message: "Мир заключается только на срок в днях" };
  await expirePeaces(gameId);
  const to = await prisma.team.findFirst({ where: { id: toId, gameId } });
  if (!to) return { ok: false, message: "Команда не найдена" };
  if (to.status === "defeated") return { ok: false, message: "Команда выбыла из игры" };
  const existing = await prisma.peace.findFirst({ where: { gameId, status: { in: ["PROPOSED", "ACTIVE"] }, OR: [{ fromId, toId }, { fromId: toId, toId: fromId }] } });
  if (existing?.status === "ACTIVE") return { ok: false, message: "Мир с этой командой уже действует" };
  if (existing) return { ok: false, message: "Предложение мира уже ждёт ответа" };
  const from = await prisma.team.findUniqueOrThrow({ where: { id: fromId }, select: { name: true } });
  await prisma.peace.create({ data: { gameId, fromId, toId, days } });
  const offer = days === 0 ? { term: " до конца игры", n: 0 } : { term: " на {n} дн.", n: days };
  journal(gameId, "peace_offered", { teamId: fromId, vars: { team: from.name, other: to.name, ...offer } });
  journal(gameId, "peace_offered", { teamId: toId, vars: { team: from.name, other: to.name, ...offer } });
  notifyTeam(gameId, toId, "Предложение мира от команды «{team}»", "Команда «{team}» предлагает мир{term}: пока он действует, команды не бросают вызов городам друг друга, и расторгнуть его раньше срока нельзя. Принять или отклонить можно в меню команды.", { team: from.name, ...offer });
  publish(gameId, { type: "peace" });
  return { ok: true };
}

export async function decidePeace(gameId: string, peaceId: string, teamId: string, accept: boolean): Promise<Result> {
  const p = await prisma.peace.findFirst({ where: { id: peaceId, gameId }, include: { from: { select: { name: true } }, to: { select: { name: true } } } });
  if (!p || p.toId !== teamId) return { ok: false, message: "Предложение не найдено" };
  if (p.status !== "PROPOSED") return { ok: false, message: "Предложение уже рассмотрено" };
  // Предложение без срока или «до конца игры» из старой партии принять нельзя (решение владельца 29.11: «такой функции
  // заключить навсегда не было, только на время»); отклонить — можно.
  if (accept && !hasTerm(p.days)) return { ok: false, message: "Это предложение мира без срока или до конца игры: мир заключается только на срок в днях — предложите его заново" };
  const now = new Date();
  const until = p.days && p.days > 0 ? new Date(now.getTime() + p.days * DAY) : null;
  await prisma.peace.update({ where: { id: p.id }, data: { status: accept ? "ACTIVE" : "DECLINED", decidedAt: now, until: accept ? until : null } });
  if (accept) {
    const tv = termOf(p.days, until);
    journal(gameId, "peace_made", { everyone: true, teamId: p.fromId, vars: { team: p.from.name, other: p.to.name, ...tv } });
    await closeTrialsForPeace(gameId, p.fromId, p.toId, p.from.name, p.to.name);
    notifyTeam(gameId, p.fromId, "мир заключён", p.days === null ? "Команда «{team}» приняла мир: города друг друга не вызываются, пока одна из сторон не расторгнет мир." : "Команда «{team}» приняла мир{term}: города друг друга не вызываются, расторгнуть мир раньше срока нельзя.", { team: p.to.name, ...tv });
  } else {
    journal(gameId, "peace_declined", { teamId: p.fromId, vars: { team: p.from.name, other: p.to.name } });
    notifyTeam(gameId, p.fromId, "мир отклонён", "Команда «{team}» отклонила предложение мира.", { team: p.to.name });
  }
  publish(gameId, { type: "peace" });
  return { ok: true };
}

/** Расторжение: сразу, без ответа второй стороны, с новостью для всех команд. */
export async function breakPeace(gameId: string, peaceId: string, teamId: string): Promise<Result> {
  const p = await prisma.peace.findFirst({ where: { id: peaceId, gameId }, include: { from: { select: { name: true } }, to: { select: { name: true } } } });
  if (!p || (p.fromId !== teamId && p.toId !== teamId)) return { ok: false, message: "Мир не найден" };
  if (p.status !== "ACTIVE") return { ok: false, message: "Мир не действует" };
  // Мир на срок расторгнуть нельзя (решение владельца 22.10): он кончится сам.
  if (p.days !== null) return p.days === 0 ? { ok: false, message: "Мир заключён до конца игры: расторгнуть его нельзя" } : { ok: false, message: "Мир заключён до {date}: расторгнуть его раньше нельзя", vars: { date: (p.until ?? new Date()).toLocaleDateString("ru-RU") } };
  await prisma.peace.update({ where: { id: p.id }, data: { status: "ENDED", endedAt: new Date(), endedById: teamId } });
  const me = p.fromId === teamId ? p.from.name : p.to.name, other = p.fromId === teamId ? p.to.name : p.from.name;
  const otherId = p.fromId === teamId ? p.toId : p.fromId;
  journal(gameId, "peace_broken", { everyone: true, teamId, vars: { team: me, other } });
  notifyTeam(gameId, otherId, "мир расторгнут", "Команда «{team}» расторгла мир: с этого момента вызовы снова возможны.", { team: me });
  publish(gameId, { type: "peace" });
  return { ok: true };
}

/**
 * Мир закрывает идущие испытания между этими командами (решение владельца 04.10): вызовы в очереди, на этапе вызова
 * и ответа и осады делами между ними прекращаются сразу, без победителя; город остаётся у хранителей, ставка не сгорает.
 */
export async function closeTrialsForPeace(gameId: string, aId: string, bId: string, aName: string, bName: string): Promise<void> {
  const now = new Date();
  const pair = { OR: [{ attackerId: aId, defenderId: bId }, { attackerId: bId, defenderId: aId }] };
  const battles = await prisma.battle.findMany({ where: { gameId, status: { in: ["QUEUED", "ATTACK", "DEFENSE"] }, ...pair }, select: { id: true, attackerId: true, bookCode: true, status: true, violation: true, defenseFactor: true } });
  const sieges = await prisma.siege.findMany({ where: { gameId, status: "ACTIVE", ...pair }, select: { id: true, attackerId: true, nodeKey: true } });
  if (!battles.length && !sieges.length) return;
  const nameOf = (id: string) => (id === aId ? aName : bName), otherOf = (id: string) => (id === aId ? bName : aName);
  await prisma.$transaction([
    prisma.battle.updateMany({ where: { id: { in: battles.map((b) => b.id) } }, data: { status: "CANCELLED", resolvedAt: now } }),
    prisma.siege.updateMany({ where: { id: { in: sieges.map((s) => s.id) } }, data: { status: "CANCELLED", resolvedAt: now } }),
  ]);
  // Вызов, о котором хранители ещё не знали (до одобрения записей, без нарушения мира), закрывается тихо: новость только претендентам (решение владельца 31.10).
  for (const b of battles) journal(gameId, "trial_peace", { everyone: b.status === "DEFENSE" || b.violation || b.defenseFactor > 1, teamId: b.attackerId, vars: { team: nameOf(b.attackerId), other: otherOf(b.attackerId), book: b.bookCode } });
  if (sieges.length) {
    const nodes = await prisma.mapNode.findMany({ where: { gameId, key: { in: sieges.map((s) => s.nodeKey) } }, select: { key: true, bookCode: true } });
    const book = new Map(nodes.map((n) => [n.key, n.bookCode ?? ""]));
    for (const s of sieges) journal(gameId, "siege_peace", { everyone: true, teamId: s.attackerId, vars: { team: nameOf(s.attackerId), other: otherOf(s.attackerId), book: book.get(s.nodeKey) ?? "" } });
  }
  publish(gameId, { type: "battles" });
  publish(gameId, { type: "map" });
  publish(gameId, { type: "cities" });
}

/**
 * Страховка при запуске сервера: если между командами действует мир, идущих испытаний между ними быть не должно.
 * Закрывает такие вызовы и осады во всех играх (нужно для партий, где мир заключили до правила 04.10).
 */
export async function closeTrialsForAllPeaces(log: { info: (o: object, msg: string) => void }): Promise<number> {
  // Только идущие партии (решение владельца 03.12, services/gameOpen.ts): в завершённой испытания уже сняты концом игры.
  const peaces = await prisma.peace.findMany({ where: { status: "ACTIVE", game: { status: "ACTIVE" } }, include: { from: { select: { name: true } }, to: { select: { name: true } } } });
  let closed = 0;
  for (const p of peaces) {
    const pair = { OR: [{ attackerId: p.fromId, defenderId: p.toId }, { attackerId: p.toId, defenderId: p.fromId }] };
    const n = await prisma.battle.count({ where: { gameId: p.gameId, status: { in: ["QUEUED", "ATTACK", "DEFENSE"] }, ...pair } }) + await prisma.siege.count({ where: { gameId: p.gameId, status: "ACTIVE", ...pair } });
    if (!n) continue;
    await closeTrialsForPeace(p.gameId, p.fromId, p.toId, p.from.name, p.to.name);
    closed += n;
  }
  if (closed) log.info({ closed }, "испытания между командами в мире закрыты");
  return closed;
}

/**
 * Защита города ×2 при нарушении мира в игре из двух команд — только у мира на срок от одного дня (решение владельца
 * 29.11: «для тех команд, которые заключили навсегда, отмени X2. Потому что это несправедливо»). Мир без срока или до
 * конца игры (days = null или 0, из партий до правила 22.10) нарушается так же, как раньше, но защиту не удваивает.
 */
export const peaceDoublesDefense = (days: number | null): boolean => days !== null && days >= 1;

/** Вызов и запись нарушенного им мира: violatePeace кончает мир сразу после создания вызова (Battle.declaredAt). */
const VIOLATION_LINK_BEFORE_MS = 10_000, VIOLATION_LINK_AFTER_MS = 120_000;

/**
 * Разово при запуске (решение владельца 29.11: «Нужно отменить X2 во всех текущих активных сессиях. У них не должно
 * сработать X2 защита… Именно для тех, между которыми был заключен мир навсегда»): у идущих вызовов (в очереди, ход
 * нападения, ход ответа) идущих партий, где защита удвоена нарушением мира без срока или до конца игры, множитель — 1:
 * хранителям снова нужно столько, сколько ставка (в пределах предела ответа), потребность только уменьшается.
 * Какой мир нарушен вызовом, видно по записи мира той же пары команд: violated, кончила команда претендентов, кончился
 * в те же секунды, когда объявлен вызов (несколько — самая ранняя, ни одной — вызов не трогается). Вызов получает
 * violation: раньше «мир нарушен» и знание хранителей о вызове давал множитель.
 * Обеим командам — известие с новым числом (разбор 29.11: в летописи осталось «нужно» со старым числом, а хранителям,
 * у которых зачтённого уже хватает, надо самим отправить ответ). Записи в летопись нет: незнакомый вид записи старое
 * приложение показало бы служебным словом. Повторный запуск ничего не меняет и не шлёт: множитель уже 1.
 * Мир на срок и разрешённые вызовы не трогаются.
 */
export async function undoTermlessDoubling(log: { info: (o: object, msg: string) => void }): Promise<number> {
  const games = (await prisma.game.findMany({ where: { status: "ACTIVE" }, select: { id: true } })).map((g) => g.id);
  if (!games.length) return 0;
  const battles = await prisma.battle.findMany({ where: { gameId: { in: games }, status: { in: ["QUEUED", "ATTACK", "DEFENSE"] }, defenseFactor: { gt: 1 } }, select: { id: true, gameId: true, attackerId: true, defenderId: true, declaredAt: true, bookCode: true, bid: true, defenseCap: true } });
  let fixed = 0;
  for (const b of battles) {
    const at = b.declaredAt.getTime();
    const p = await prisma.peace.findFirst({
      where: { gameId: b.gameId, violated: true, endedById: b.attackerId, OR: [{ fromId: b.attackerId, toId: b.defenderId }, { fromId: b.defenderId, toId: b.attackerId }], endedAt: { gte: new Date(at - VIOLATION_LINK_BEFORE_MS), lte: new Date(at + VIOLATION_LINK_AFTER_MS) } },
      orderBy: { endedAt: "asc" }, select: { days: true },
    });
    if (!p || peaceDoublesDefense(p.days)) continue;
    const upd = await prisma.battle.updateMany({ where: { id: b.id, defenseFactor: { gt: 1 } }, data: { defenseFactor: 1, violation: true } });
    if (!upd.count) continue;
    fixed++;
    const vars = { book: b.bookCode, need: Math.min(b.bid, b.defenseCap && b.defenseCap > 0 ? b.defenseCap : Infinity) };
    notifyTeam(b.gameId, b.defenderId, "защита города {book} больше не удвоена", "Мир был без срока или до конца игры: для ответа вашему городу {book} теперь нужно столько стихов, сколько ставка, а не вдвое больше — {need}.", vars);
    notifyTeam(b.gameId, b.attackerId, "защита города {book} больше не удвоена", "Мир был без срока или до конца игры: хранителям города {book} теперь нужно столько стихов, сколько ставка, а не вдвое больше — {need}.", vars);
  }
  if (fixed) log.info({ fixed }, "защита ×2 от мира без срока или до конца игры снята с идущих вызовов");
  return fixed;
}

/**
 * Нарушение мира вызовом (решение владельца 22.10): вызов при действующем мире разрешён, но мир кончается сразу,
 * нарушитель записывается, всем командам — новость, пострадавшим — уведомление. Возвращает срок нарушенного мира
 * (days; null — мир без срока, 0 — до конца игры, оба из старых партий) или null, если мира не было.
 */
export async function violatePeace(gameId: string, attackerId: string, defenderId: string, bookCode: string): Promise<{ days: number | null } | null> {
  const p = await prisma.peace.findFirst({ where: { gameId, status: "ACTIVE", OR: [{ fromId: attackerId, toId: defenderId }, { fromId: defenderId, toId: attackerId }], AND: [{ OR: [{ until: null }, { until: { gt: new Date() } }] }] }, include: { from: { select: { name: true } }, to: { select: { name: true } } } });
  if (!p) return null;
  await prisma.peace.update({ where: { id: p.id }, data: { status: "ENDED", endedAt: new Date(), endedById: attackerId, violated: true } });
  const me = p.fromId === attackerId ? p.from.name : p.to.name, other = p.fromId === attackerId ? p.to.name : p.from.name;
  journal(gameId, "peace_violated", { everyone: true, teamId: attackerId, vars: { team: me, other, book: bookCode } });
  notifyTeam(gameId, defenderId, "мир нарушен", "Команда «{team}» нарушила мир вызовом вашему городу {book}. Мир кончился.", { team: me, book: bookCode });
  publish(gameId, { type: "peace" });
  return { days: p.days };
}
