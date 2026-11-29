import { prisma } from "../db.js";
import { byPerson } from "./membership.js";
import { publish } from "./events.js";
import { notifyTeam } from "./notify.js";
import { msg, toLocale, type Locale } from "./i18n.js";
import { rulesOf } from "./rules.js";
import { standings } from "./game.js";
import { setSettings } from "./gameSettings.js";

/**
 * Журнал событий игры (решения владельца 18.09, глава 4). Одна запись — одно событие: вид (kind), команда, участник,
 * подстановки. Из журнала собираются: лента команды «Что случилось» (E-04), новости для всех команд об испытаниях
 * без ставок и чисел стихов (S-15), воскресная летопись (E-01, без «слова администратора»), «Моё служение»
 * участника и доска активности администратора (E-03), «Книга сезона» (E-10).
 * Тексты — русские шаблоны с {подстановками}; клиент показывает их через свой словарь, письма — через msg().
 */

export type JournalKind =
  | "deed_submitted" | "deed_approved" | "deed_returned" | "deed_assigned" | "deed_assign_declined"
  | "order_solved" | "task_solved" | "city_captured" | "ruins_taken" | "treasure"
  | "trial_declared" | "trial_queued" | "trial_started" | "trial_defense" | "trial_repelled" | "trial_won" | "trial_burnt" | "trial_cancelled" | "trial_peace"
  | "siege_declared" | "siege_won" | "siege_repelled" | "siege_peace"
  | "trade_proposed" | "trade_countered" | "trade_done" | "trade_cancelled"
  | "passage_granted" | "passage_denied" | "sea_landed"
  | "penalty" | "role_changed" | "capital_moved"
  | "quarry_submitted" | "quarry_approved" | "quarry_returned" | "paved"
  | "peace_offered" | "peace_made" | "peace_declined" | "peace_broken" | "peace_ended" | "peace_violated"
  | "ally_requested" | "ally_joined" | "ally_declined"
  | "visit_submitted" | "visit_approved" | "visit_rejected" | "visit_expired"
  | "chronicle" | "game_finished"
  // Полнота летописи (решение владельца 01.11: «добавь туда события, которые проходят через уведомления»).
  | "trial_submitted" | "answer_submitted" | "trial_approved" | "trial_entry_returned" | "trial_dropped" | "defense_doubled"
  | "city_fatigue" | "city_locked" | "city_approached"
  | "passage_requested" | "passage_given" | "passage_refused" | "passage_expired" | "trade_rejected"
  | "support_answered" | "ship_ready" | "deed_released" | "deeds_frozen" | "deeds_unfrozen"
  | "member_left" | "member_joined" | "member_moved" | "member_rejoined"
  // Городская стена (решение владельца 01.11).
  | "wall_block_submitted" | "wall_block_approved" | "wall_block_returned" | "wall_applied" | "wall_scouted" | "wall_repair_submitted" | "wall_block_repaired"
  // Разбитые бурей корабли (решение владельца 04.11).
  | "wreck_appeared" | "wreck_submitted" | "wreck_rewarded" | "wreck_returned" | "wreck_sunk" | "wall_cargo_laid";

export type JournalVars = Record<string, string | number>;

/** Шаблоны текста по виду события. {team} — команда записи, {other} — другая команда, {book} — код книги (подставится название). */
export const JOURNAL_TEXT: Record<JournalKind, string> = {
  deed_submitted: "{user} сдал(а) дело «{deed}» на проверку",
  deed_approved: "Дело «{deed}» принято{who}: перекрёсток открыт",
  deed_assigned: "{who} поручил(а) вам дело «{deed}»: сутки взять его можете только вы",
  deed_assign_declined: "{user} не может взять порученное дело «{deed}»: оно снова свободно",
  deed_returned: "Дело «{deed}» возвращено на доработку{comment}",
  order_solved: "{user} собрал(а) порядок районов города {book}",
  task_solved: "{user} решил(а) район {n} города {book}",
  city_captured: "Команда «{team}» взяла город {book}{capital}",
  ruins_taken: "Команда «{team}» заняла опустевший город {book}",
  // Находка в руинах убрана (решение владельца 09.11); шаблон остаётся для записей прошлых партий.
  treasure: "Находка в руинах города {book}: знак шифра города {other}",
  trial_declared: "Команда «{team}» бросила вызов городу {book} команды «{other}»",
  trial_queued: "Команда «{team}» встала в очередь на город {book} команды «{other}»",
  trial_started: "Вызов команды «{team}» городу {book} команды «{other}» начался",
  trial_defense: "Команда «{team}» пошла на город {book} команды «{other}»: пошло время ответа",
  trial_repelled: "Город {book} устоял: команда «{other}» отбила вызов команды «{team}»",
  trial_won: "Команда «{team}» взяла город {book} у команды «{other}»",
  trial_burnt: "Вызов команды «{team}» городу {book} команды «{other}» сгорел",
  trial_cancelled: "Вызов команды «{team}» городу {book} отменён",
  trial_peace: "Испытание за город {book} между командами «{team}» и «{other}» прекращено: заключён мир",
  siege_peace: "Осада города {book} командой «{team}» снята: с командой «{other}» заключён мир",
  trade_proposed: "Посол команды «{team}» предложил команде «{other}» обмен: город {book}",
  trade_countered: "Команда «{other}» предложила взамен город {book}",
  trade_done: "Команды «{team}» и «{other}» обменялись городами: {book} ушёл к «{other}», {book2} — к «{team}»",
  trade_cancelled: "Обмен городами между командами «{team}» и «{other}» отменён",
  siege_declared: "Команда «{team}» объявила осаду делами городу {book} команды «{other}»",
  siege_won: "Осада удалась: город {book} перешёл команде «{team}» от команды «{other}»",
  siege_repelled: "Осада отбита: город {book} остаётся у команды «{other}»",
  passage_granted: "Команда «{other}» разрешила проход через город {book}",
  passage_denied: "Команда «{other}» не разрешила проход через город {book}",
  sea_landed: "{user} привёл(а) корабль к другому острову",
  penalty: "Штраф администратора: участок пути аннулирован",
  role_changed: "{user}: роль {role}",
  capital_moved: "Столица перенесена",
  quarry_submitted: "{user} сдал(а) общее дело «{deed}» в Каменоломне",
  quarry_approved: "Каменоломня: дело «{deed}» принято, команда получила камней: {n}",
  quarry_returned: "Каменоломня: дело «{deed}» возвращено на доработку{comment}",
  paved: "{user} вымостил(а) дорогу камнем из Каменоломни",
  wreck_appeared: "Разбитый бурей корабль просит помощи: срочное задание «{deed}»",
  wreck_submitted: "{user} сдал(а) срочное задание «{deed}» с разбитого корабля",
  wreck_rewarded: "Капитан корабля отблагодарил команду за «{deed}»: {cargo}",
  wreck_returned: "Срочное задание «{deed}» возвращено на доработку{comment}",
  wreck_sunk: "Корабль затонул, не дождавшись помощи: срочное задание «{deed}» закрыто",
  wall_cargo_laid: "{user} положил(а) в стену города {book} блок из груза корабля. Толщина стены — {n} стихов",
  peace_offered: "Команда «{team}» предложила мир команде «{other}»{term}",
  peace_made: "Команды «{team}» и «{other}» заключили мир{term}",
  peace_declined: "Команда «{other}» отклонила предложение мира",
  peace_broken: "Команда «{team}» расторгла мир с командой «{other}»",
  peace_ended: "Срок мира между командами «{team}» и «{other}» вышел",
  peace_violated: "Команда «{team}» нарушила мир с командой «{other}» вызовом городу {book}",
  ally_requested: "Команда «{team}» просит команду «{other}» о защитном союзе против команды «{third}» за город {book}",
  ally_joined: "Команда «{team}» встала на защиту города {book} команды «{other}» против команды «{third}»",
  ally_declined: "Команда «{other}» отказала команде «{team}» в защитном союзе за город {book}",
  visit_submitted: "{user} сдал(а) отчёт о визите к адресату города {book}",
  visit_approved: "Отчёт команды «{team}» о визите к адресату города {book} принят",
  visit_rejected: "Отчёт команды «{team}» о визите к адресату города {book} не принят: город свободен",
  visit_expired: "Команда «{team}» не сдала отчёт о визите к адресату города {book} в тот же день: город свободен",
  chronicle: "Летопись недели",
  game_finished: "Игра завершена{winner}",
  trial_submitted: "Вызов городу {book} отправлен на проверку: {verses} стихов",
  answer_submitted: "Ответ за город {book} отправлен на проверку: {verses} стихов",
  trial_approved: "Вызов городу {book} одобрен: {verses} стихов. Капитан начинает испытание кнопкой «Испытать»",
  trial_entry_returned: "Запись {side} за город {book} возвращена администратором: {ref}{comment}",
  trial_dropped: "Вызов городу {book} снят из очереди: {why}",
  // Текст без числа (решение владельца 29.11: стихи хранителей считаются за два): у старых записей need — прежнее удвоенное число.
  defense_doubled: "Защита города {book} удвоена: мир нарушен в игре из двух команд, каждый стих хранителей в ответе считается за два",
  // Усталость города отменена 07.11; текст нужен старым записям летописи.
  city_fatigue: "Город {book} слабеет: из города давно не делали дел, уровень испытания снизился на {n}",
  city_locked: "Город {book} закреплён до {date}: каждый хранитель выучил всю книгу",
  city_approached: "К городу {book} подошла команда «{team}»",
  passage_requested: "Команда «{team}» просит проход через город {book} команды «{other}»{message}",
  passage_given: "Проход через город {book} для команды «{team}» разрешён",
  passage_refused: "В проходе через город {book} команде «{team}» отказано",
  passage_expired: "Запрос команды «{team}» на проход через город {book} команды «{other}» остался без ответа: отказ",
  trade_rejected: "Команда «{team}» не приняла встречный город {book}: сделка продолжается",
  support_answered: "Ответ поддержки{task}: {answer}",
  ship_ready: "Корабль готов к отплытию: дело «{deed}» принято, капитан или кормчий выбирает, куда высадиться",
  deed_released: "Дело «{deed}» не сдано за {days} дн. и снова свободно для всей команды",
  deeds_frozen: "Взятие дел закрыто на {n} дн., до {date}{reason}",
  deeds_unfrozen: "Взятие дел снова открыто",
  member_left: "{user} переведён(а) администратором в команду «{team}»",
  member_joined: "{user} переведён(а) администратором из команды «{team}»",
  member_moved: "Администратор перевёл вас в команду «{team}»",
  member_rejoined: "{user} из выбывшей команды «{team}» вступил(а) в команду по приглашению",
  wall_block_submitted: "{user} сдал(а) блок стены города {book}: {ref}",
  wall_block_approved: "Блок стены города {book} принят: {ref}. Толщина стены — {n} стихов",
  wall_block_returned: "Блок стены города {book} возвращён администратором: {ref}{comment}",
  wall_applied: "Стена города {book} легла в ответ: зачтено {n} стихов{burnt}",
  wall_scouted: "{user} разведал(а) стену города {book}: {result}",
  wall_repair_submitted: "{user} сдал(а) починку блока стены города {book}: {part} из {ref}",
  wall_block_repaired: "Блок стены города {book} починен: {ref}. Толщина стены — {n} стихов",
};

/** Текст записи на языке получателя (для писем и летописи). */
export function journalText(locale: Locale, kind: JournalKind, vars: JournalVars): string {
  return msg(locale, JOURNAL_TEXT[kind], vars);
}

/** Имя участника для записей: отображаемое имя или ник. */
export async function nick(userId: string): Promise<string> {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { nickname: true, displayName: true } });
  return u?.displayName || u?.nickname || "";
}
/** Названия команд по id. */
export async function teamNames(...ids: string[]): Promise<string[]> {
  const rows = await prisma.team.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
  return ids.map((id) => rows.find((r) => r.id === id)?.name ?? "");
}
export const ROLE_RU: Record<string, string> = { NONE: "без роли", SCOUT: "разведчик", PROPHET: "пророк", AMBASSADOR: "посол", CHRONICLER: "летописец", HELMSMAN: "кормчий", WARRIOR: "воин" };

/**
 * Записать событие. Не ломает запрос: ошибка только в консоль.
 * `personal` — личная запись участника (решение владельца 01.11: штраф, перевод, возврат записи): без команды, видна
 * только ему в его летописи; teamId при этом нужен лишь для рассылки события его команде.
 */
export function journal(gameId: string, kind: JournalKind, o: { teamId?: string | null; userId?: string | null; everyone?: boolean; vars?: JournalVars; text?: string; personal?: boolean } = {}): void {
  void prisma.journal.create({ data: { gameId, kind, teamId: o.personal ? null : o.teamId ?? null, userId: o.userId ?? null, everyone: o.everyone ?? false, vars: o.vars ?? {}, text: o.text ?? "" } })
    // Запись одной команды — событие только ей (новость для всех — всем): иначе каждая сдача дела будила всю игру (прогон 23.10).
    .then(() => publish(gameId, { type: "journal", teamId: o.everyone ? undefined : o.teamId ?? undefined }))
    .catch((e) => console.error("journal failed", e));
}

/** Летопись команды (решение владельца 14.11): записи за 15 дней, раскрываются страницами по 60. */
export const FEED_PAGE = 60;
export const FEED_DAYS = 15;
/** Порядок летописи: по времени, при равном времени — по id; так же режутся страницы. */
const FEED_ORDER = [{ createdAt: "desc" as const }, { id: "desc" as const }];

/** Лента команды: свои записи и новости для всех, новые сверху. */
export async function feed(gameId: string, teamId: string, limit = FEED_PAGE) {
  const rows = await prisma.journal.findMany({ where: { gameId, OR: [{ teamId }, { everyone: true }] }, orderBy: FEED_ORDER, take: limit });
  // Дело из летописи открывается и у участников (просьба владельца 25.10: «у админа прожимаются, у участников нет») — только записи своей команды.
  const taskIdOf = await journalTaskIds(gameId, rows.filter((r) => r.teamId === teamId));
  return rows.map((r) => ({ id: r.id, kind: r.kind as JournalKind, vars: r.vars as JournalVars, text: r.text, everyone: r.everyone, mine: r.teamId === teamId, at: r.createdAt.getTime(), taskId: r.teamId === teamId ? taskIdOf(r) : null }));
}

/** Личные записи участника (без команды): штрафы, переводы, возвраты записей — только ему. */
export async function personalFeed(gameId: string, userId: string, limit = 30) {
  const rows = await prisma.journal.findMany({ where: { gameId, userId, teamId: null, everyone: false }, orderBy: FEED_ORDER, take: limit });
  return rows.map((r) => ({ id: r.id, kind: r.kind as JournalKind, vars: r.vars as JournalVars, text: r.text, everyone: false, mine: true, personal: true as const, at: r.createdAt.getTime(), taskId: personalTaskId(r) }));
}
/**
 * Личные записи о поручении ведут к делу (замечание сверки 14.11: после отказа капитану не искать дело заново среди
 * одинаковых): id дела лежит в vars.taskId.
 */
const ASSIGN_KINDS = new Set<string>(["deed_assigned", "deed_assign_declined"]);
function personalTaskId(r: { kind: string; vars: unknown }): string | null {
  const id = (r.vars as Record<string, unknown> | null)?.taskId;
  return ASSIGN_KINDS.has(r.kind) && typeof id === "string" ? id : null;
}

/**
 * Следующая страница летописи: записи старше данной (время и id последней показанной), но не старше 15 дней — команды,
 * новости для всех и личные записи участника вместе. `more` — есть ли ещё записи дальше в тех же 15 днях.
 */
export async function feedOlder(gameId: string, teamId: string, userId: string, before: { at: number; id: string }, limit = FEED_PAGE) {
  const at = new Date(before.at), since = new Date(Date.now() - FEED_DAYS * 86_400_000);
  const rows = await prisma.journal.findMany({
    where: { gameId, AND: [
      { OR: [{ teamId }, { everyone: true }, { userId, teamId: null, everyone: false }] },
      { createdAt: { gte: since } },
      { OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: before.id } }] },
    ] },
    orderBy: FEED_ORDER, take: limit + 1,
  });
  const page = rows.slice(0, limit);
  const taskIdOf = await journalTaskIds(gameId, page.filter((r) => r.teamId === teamId));
  return {
    items: page.map((r) => {
      const personal = r.teamId === null && !r.everyone;
      return { id: r.id, kind: r.kind as JournalKind, vars: r.vars as JournalVars, text: r.text, everyone: r.everyone, mine: personal || r.teamId === teamId, ...(personal ? { personal: true as const } : {}), at: r.createdAt.getTime(), taskId: r.teamId === teamId ? taskIdOf(r) : personal ? personalTaskId(r) : null };
    }),
    more: rows.length > limit,
  };
}

const DEED_KINDS = new Set<string>(["deed_submitted", "deed_approved", "deed_returned"]);
/**
 * Дело, к которому относится запись летописи (решение владельца 30.09): у новых записей id лежит в vars.taskId; у старых —
 * последняя сдача той же команды с таким названием дела. Возвращает функцию «запись → id дела или null».
 */
export async function journalTaskIds(gameId: string, rows: Array<{ kind: string; vars: unknown; teamId: string | null }>) {
  const need = rows.filter((r) => DEED_KINDS.has(r.kind) && !(r.vars as Record<string, unknown>).taskId && r.teamId);
  const byTeamTitle = new Map<string, string>();
  if (need.length) {
    const tasks = await prisma.teamEdgeTask.findMany({ where: { gameId, teamId: { in: [...new Set(need.map((r) => r.teamId!))] }, status: { not: "OPEN" } }, select: { id: true, teamId: true, submittedAt: true, deed: { select: { title: true } } }, orderBy: { submittedAt: "desc" } });
    for (const tk of tasks) { const k = `${tk.teamId}|${tk.deed.title}`; if (!byTeamTitle.has(k)) byTeamTitle.set(k, tk.id); }
  }
  return (r: { kind: string; vars: unknown; teamId: string | null }): string | null => {
    if (!DEED_KINDS.has(r.kind)) return null;
    const v = r.vars as Record<string, unknown>;
    return typeof v.taskId === "string" ? v.taskId : byTeamTitle.get(`${r.teamId}|${String(v.deed ?? "")}`) ?? null;
  };
}

/** Личные записи о действиях администратора: в «последнюю активность» участника не идут. */
const PASSIVE_KINDS = new Set<string>(["trial_entry_returned", "deeds_frozen", "deeds_unfrozen", "member_moved", "wall_block_returned", "deed_assigned", "deed_assign_declined"]);
/** Сводка участника: дела, районы, стихи, переправы (E-03 «Моё служение»). */
export interface ServiceStats { deeds: number; deedsPending: number; tasks: number; orders: number; cities: number; verses: number; trips: number; lastActiveAt: number | null }
/** teamIds — одна команда или все команды человека в игре (выбывшая и новая, решение владельца 10.11): тогда сводка за обе. */
export async function serviceStats(gameId: string, userId: string, teamIds: string | string[]): Promise<ServiceStats> {
  const teamId = Array.isArray(teamIds) ? { in: teamIds } : teamIds;
  // Общие дела Каменоломни (решение владельца 07.10): принятое дело идёт в зачёт тем, кого отметили при сдаче.
  const [deeds, deedsPending, quarryDone, quarryPending, entries, rows, wall] = await Promise.all([
    prisma.teamEdgeTask.count({ where: { gameId, teamId, status: "APPROVED", paved: false, OR: [{ takenById: userId }, { participants: { has: userId } }] } }),
    prisma.teamEdgeTask.count({ where: { gameId, teamId, status: { in: ["TAKEN", "SUBMITTED"] }, OR: [{ takenById: userId }, { participants: { has: userId } }] } }),
    prisma.quarryWork.count({ where: { gameId, teamId, status: "APPROVED", participants: { has: userId } } }),
    prisma.quarryWork.count({ where: { gameId, teamId, status: "SUBMITTED", participants: { has: userId } } }),
    // Зачтённые копии (carried) — те же стихи ещё раз: не считаются. Блоки стены (01.11) — выученные стихи, считаются.
    prisma.battleEntry.findMany({ where: { userId, teamId, status: "APPROVED", carried: false, battle: { gameId } }, select: { startIdx: true, endIdx: true } }),
    prisma.journal.findMany({ where: { gameId, userId, OR: [{ teamId }, { teamId: null }] }, select: { kind: true, createdAt: true } }),
    prisma.wallBlock.findMany({ where: { gameId, userId, teamId, status: "APPROVED", cargo: false }, select: { startIdx: true, endIdx: true } }),
  ]);
  const count = (k: JournalKind) => rows.filter((r) => r.kind === k).length;
  // Записи о действиях администратора над участником — не его активность.
  const last = rows.filter((r) => !PASSIVE_KINDS.has(r.kind)).reduce<number | null>((a, r) => (a === null || r.createdAt.getTime() > a ? r.createdAt.getTime() : a), null);
  const verses = [...entries, ...wall].reduce((a, e) => a + (e.endIdx - e.startIdx + 1), 0);
  return { deeds: deeds + quarryDone, deedsPending: deedsPending + quarryPending, tasks: count("task_solved"), orders: count("order_solved"), cities: count("city_captured") + count("ruins_taken"), verses, trips: count("sea_landed"), lastActiveAt: last };
}

/**
 * Сводки сразу для многих участников — пятью запросами на всю партию (ревизия скорости 15.11). Раньше доска активности и
 * рейтинг игроков вызывали `serviceStats` для каждого участника: семь запросов на человека, 192 запроса на 27 игроков,
 * и так при каждом входе в игру; десять одновременных входов занимали все соединения с базой. Правила подсчёта те же,
 * что в `serviceStats` (тест сверяет числа по каждому участнику). `key` — под каким ключом вернуть сводку: один человек
 * может запрашиваться несколько раз с разными наборами команд.
 */
export async function serviceStatsAll(gameId: string, people: ReadonlyArray<{ key: string; userId: string; teamIds: readonly string[] }>): Promise<Map<string, ServiceStats>> {
  const out = new Map<string, ServiceStats>();
  const byUser = new Map<string, Array<{ teams: ReadonlySet<string>; st: ServiceStats }>>();
  for (const p of people) {
    const st: ServiceStats = { deeds: 0, deedsPending: 0, tasks: 0, orders: 0, cities: 0, verses: 0, trips: 0, lastActiveAt: null };
    out.set(p.key, st);
    const list = byUser.get(p.userId); const item = { teams: new Set(p.teamIds), st };
    if (list) list.push(item); else byUser.set(p.userId, [item]);
  }
  if (people.length === 0) return out;
  const [tasks, works, entries, wall, journal] = await Promise.all([
    prisma.teamEdgeTask.findMany({ where: { gameId, status: { in: ["APPROVED", "TAKEN", "SUBMITTED"] } }, select: { teamId: true, status: true, paved: true, takenById: true, participants: true } }),
    prisma.quarryWork.findMany({ where: { gameId, status: { in: ["APPROVED", "SUBMITTED"] } }, select: { teamId: true, status: true, participants: true } }),
    prisma.battleEntry.findMany({ where: { status: "APPROVED", carried: false, battle: { gameId } }, select: { userId: true, teamId: true, startIdx: true, endIdx: true } }),
    prisma.wallBlock.findMany({ where: { gameId, status: "APPROVED", cargo: false }, select: { userId: true, teamId: true, startIdx: true, endIdx: true } }),
    prisma.journal.groupBy({ by: ["userId", "teamId", "kind"], where: { gameId, userId: { not: null } }, _count: { _all: true }, _max: { createdAt: true } }),
  ]);
  /** Сводки человека, в набор команд которых входит эта команда (null — запись без команды: идёт всем его сводкам). */
  const each = (userId: string | null, teamId: string | null, fn: (st: ServiceStats) => void) => {
    if (!userId) return;
    for (const it of byUser.get(userId) ?? []) if (teamId === null || it.teams.has(teamId)) fn(it.st);
  };
  for (const t of tasks) {
    // Дело идёт в зачёт взявшему и отмеченным при сдаче — каждому один раз.
    for (const u of new Set([...(t.takenById ? [t.takenById] : []), ...t.participants])) {
      if (t.status === "APPROVED") { if (!t.paved) each(u, t.teamId, (st) => { st.deeds++; }); }
      else each(u, t.teamId, (st) => { st.deedsPending++; });
    }
  }
  for (const w of works) for (const u of new Set(w.participants)) each(u, w.teamId, (st) => { if (w.status === "APPROVED") st.deeds++; else st.deedsPending++; });
  for (const e of [...entries, ...wall]) each(e.userId, e.teamId, (st) => { st.verses += e.endIdx - e.startIdx + 1; });
  for (const r of journal) {
    const n = r._count._all, at = r._max.createdAt?.getTime() ?? null;
    each(r.userId, r.teamId, (st) => {
      if (r.kind === "task_solved") st.tasks += n;
      else if (r.kind === "order_solved") st.orders += n;
      else if (r.kind === "city_captured" || r.kind === "ruins_taken") st.cities += n;
      else if (r.kind === "sea_landed") st.trips += n;
      // Записи о действиях администратора над участником — не его активность.
      if (at !== null && !PASSIVE_KINDS.has(r.kind) && (st.lastActiveAt === null || at > st.lastActiveAt)) st.lastActiveAt = at;
    });
  }
  return out;
}

/** Доска активности для администратора: все участники игры с той же сводкой, самые активные сверху. */
export async function activityBoard(gameId: string) {
  const all = await prisma.membership.findMany({ where: { team: { gameId } }, select: { userId: true, teamId: true, role: true, gameRole: true, joinedAt: true, user: { select: { nickname: true, displayName: true, avatarId: true } }, team: { select: { name: true, color: true, avatarId: true, status: true } } } });
  // Один человек — одна строка (решение владельца 10.11): команда — та, что в строю, числа — за все его команды в игре.
  const people = byPerson(all);
  const stats = await serviceStatsAll(gameId, people.map(({ main: m, teamIds }) => ({ key: m.userId, userId: m.userId, teamIds })));
  const rows = people.map(({ main: m }) => ({ userId: m.userId, teamId: m.teamId, nickname: m.user.nickname, displayName: m.user.displayName, team: m.team.name, color: m.team.color, avatarId: m.team.avatarId, userAvatarId: m.user.avatarId, role: m.role, gameRole: m.gameRole, ...stats.get(m.userId)! }));
  const score = (r: ServiceStats) => r.deeds * 3 + r.tasks + r.orders + r.cities * 2 + Math.ceil(r.verses / 5) + r.trips;
  return rows.sort((a, b) => score(b) - score(a) || (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0));
}

/** Строки летописи за период: дела по командам, города, испытания без ставок, положение. */
export async function chronicleLines(gameId: string, from: Date, to: Date, locale: Locale): Promise<string[]> {
  const [rows, teams, table] = await Promise.all([
    prisma.journal.findMany({ where: { gameId, createdAt: { gte: from, lt: to }, kind: { not: "chronicle" } }, orderBy: { createdAt: "asc" } }),
    prisma.team.findMany({ where: { gameId }, select: { id: true, name: true } }),
    standings(gameId),
  ]);
  const name = new Map(teams.map((t) => [t.id, t.name]));
  const lines: string[] = [];
  const deeds = teams.map((t) => ({ name: t.name, n: rows.filter((r) => r.kind === "deed_approved" && r.teamId === t.id).length })).filter((d) => d.n > 0);
  lines.push(deeds.length ? msg(locale, "Дела за неделю: {list}.", { list: deeds.map((d) => `«${d.name}» — ${d.n}`).join(", ") }) : msg(locale, "Дел за неделю не принято."));
  const cities = rows.filter((r) => r.kind === "city_captured" || r.kind === "ruins_taken" || r.kind === "trial_won" || r.kind === "siege_won" || r.kind === "visit_rejected" || r.kind === "visit_expired");
  if (cities.length) lines.push(msg(locale, "Города: {list}.", { list: cities.map((r) => journalText(locale, r.kind as JournalKind, r.vars as JournalVars)).join("; ") }));
  // Этап вызова до одобрения — тайна хранителей (решение владельца 31.10): в летопись идут проверенные вызовы и итоги.
  const trials = rows.filter((r) => ["trial_defense", "trial_repelled", "trial_won", "siege_declared", "siege_won", "siege_repelled"].includes(r.kind));
  if (trials.length) lines.push(msg(locale, "Испытания: {list}.", { list: trials.map((r) => journalText(locale, r.kind as JournalKind, r.vars as JournalVars)).join("; ") }));
  const peace = rows.filter((r) => r.kind === "peace_made" || r.kind === "peace_broken" || r.kind === "peace_ended" || r.kind === "peace_violated" || r.kind === "ally_joined");
  if (peace.length) lines.push(msg(locale, "Мир: {list}.", { list: peace.map((r) => journalText(locale, r.kind as JournalKind, r.vars as JournalVars)).join("; ") }));
  lines.push(msg(locale, "Положение: {list}.", { list: table.map((s, i) => `${i + 1}. «${name.get(s.teamId) ?? s.name}» — ${msg(locale, "{n} гор.", { n: s.cities })}, ${msg(locale, "{n} дел", { n: s.deedsApproved })}`).join("; ") }));
  return lines;
}

/** Воскресная летопись: раз в неделю по правилам игры (день недели и час UTC) всем командам; записывается в журнал как новость. */
export async function sweepChronicles(now = new Date()): Promise<void> {
  const games = await prisma.game.findMany({ where: { status: "ACTIVE" }, select: { id: true, settings: true } });
  for (const g of games) {
    const rules = rulesOf(g.settings);
    const st = (g.settings as { lastChronicleAt?: string }) ?? {};
    const last = st.lastChronicleAt ? Date.parse(st.lastChronicleAt) : 0;
    if (now.getUTCDay() !== rules.chronicleWeekday || now.getUTCHours() < rules.chronicleHourUtc) continue;
    if (now.getTime() - last < 6 * 86_400_000) continue;
    await sendChronicle(g.id, now);
  }
}

/** Собрать и разослать летопись за последние 7 дней (по расписанию или по кнопке администратора). */
export async function sendChronicle(gameId: string, now = new Date()): Promise<string[]> {
  const from = new Date(now.getTime() - 7 * 86_400_000);
  const ru = await chronicleLines(gameId, from, now, "ru");
  await setSettings(gameId, { lastChronicleAt: now.toISOString() });
  journal(gameId, "chronicle", { everyone: true, text: ru.join("\n"), vars: { from: from.toISOString(), to: now.toISOString() } });
  const en = await chronicleLines(gameId, from, now, "en");
  const teams = await prisma.team.findMany({ where: { gameId }, select: { id: true } });
  for (const t of teams) notifyTeam(gameId, t.id, "летопись недели", (locale) => (locale === "en" ? en : ru).join("\n"));
  return ru;
}

/** «Книга сезона»: итоги, города, дела по командам и участникам, испытания и летописи — для показа на собрании. */
export async function seasonBook(gameId: string) {
  const game = await prisma.game.findUniqueOrThrow({ where: { id: gameId } });
  const [table, teams, deeds, rows] = await Promise.all([
    standings(gameId),
    prisma.team.findMany({ where: { gameId }, include: { members: { orderBy: { joinedAt: "asc" }, include: { user: { select: { id: true, nickname: true, displayName: true } } } }, cityStates: { where: { capturedAt: { not: null } } } }, orderBy: { index: "asc" } }),
    prisma.teamEdgeTask.findMany({ where: { gameId, status: "APPROVED", paved: false }, include: { deed: { select: { title: true, direction: true } } }, orderBy: { decidedAt: "asc" } }),
    prisma.journal.findMany({ where: { gameId, OR: [{ everyone: true }, { kind: { in: ["trial_declared", "trial_defense", "trial_repelled", "trial_won", "trial_burnt"] } }] }, orderBy: { createdAt: "asc" } }),
  ]);
  const nodes = await prisma.mapNode.findMany({ where: { gameId, bookCode: { not: null } }, select: { key: true, bookCode: true } });
  const bookOf = new Map(nodes.map((n) => [n.key, n.bookCode!]));
  const users = new Map(teams.flatMap((t) => t.members.map((m) => [m.user.id, m.user.displayName || m.user.nickname] as const)));
  // Сводки участников — одним набором запросов на партию (раньше семь запросов на каждого: 199 на «Книгу сезона»).
  const stats = await serviceStatsAll(gameId, teams.flatMap((t) => t.members.map((m) => ({ key: `${t.id}:${m.userId}`, userId: m.userId, teamIds: [t.id] }))));
  return {
    game: { name: game.name, startedAt: game.startedAt, finishedAt: game.finishedAt, winnerTeamId: game.winnerTeamId, status: game.status },
    standings: table,
    teams: teams.map((t) => ({
      id: t.id, name: t.name, color: t.color, status: t.status,
      members: t.members.map((m) => ({ userId: m.userId, name: m.user.displayName || m.user.nickname, role: m.role, gameRole: m.gameRole, ...stats.get(`${t.id}:${m.userId}`)! })),
      cities: t.cityStates.map((c) => ({ nodeKey: c.nodeKey, book: bookOf.get(c.nodeKey) ?? "", capturedAt: c.capturedAt, firstCapturedAt: c.firstCapturedAt, isCapital: c.isCapital })),
      deeds: deeds.filter((d) => d.teamId === t.id).map((d) => ({ title: d.deed.title, direction: d.deed.direction, decidedAt: d.decidedAt, by: [...new Set([d.takenById, ...d.participants])].filter((x): x is string => !!x).map((u) => users.get(u) ?? "") })),
    })),
    events: rows.map((r) => ({ id: r.id, kind: r.kind as JournalKind, vars: r.vars as JournalVars, text: r.text, at: r.createdAt })),
  };
}

export { toLocale };
