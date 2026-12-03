import { useCallback, useEffect, useState, type RefObject } from "react";
import { Link, useParams } from "react-router-dom";
import { BOOKS } from "@lotw/domain";
import { api, ApiError, apiReady, ready, type ActivityRowDto, type AwardsDto, type FeedItemDto, type JournalKind, type PeaceTeamDto, type SeasonBookDto, type ServiceStatsDto, type TopDto } from "../lib/api";
import { getLocale, t } from "../lib/i18n";
import { fmtDate, plural } from "../lib/format";
import { useUi } from "../lib/ui";
import { Icon } from "../components/Icon";
import { Chip } from "../components/Chip";
import { TeamAvatar } from "../components/TeamAvatar";
import { UserAvatar } from "../components/UserAvatar";
import { Help } from "../components/Help";
import { StatChip } from "../components/StatChip";
import { useMediaQuery } from "../lib/media";
import { EmptyState, LoadingState } from "../components/State";
import { TaskReportSheet } from "./TaskReport";
import { Tabs } from "../components/Tabs";
import { AwardRating, MyAwardsBlock, awardsTotal } from "./Awards";

/**
 * Журнал событий у игроков и администратора (решения владельца 18.09, глава 4): лента команды «Что случилось» (E-04),
 * новости для всех команд об испытаниях без ставок (S-15), «Моё служение» (E-03), мир между командами (B-12),
 * доска активности и журнал для администратора, «Книга сезона» (E-10). Тексты — те же шаблоны, что на сервере.
 */

const BOOK_BY_CODE = new Map(BOOKS.map((b) => [b.code, b]));
const bookName = (code: string) => { const b = BOOK_BY_CODE.get(code); return b ? (getLocale() === "en" ? b.nameEn : b.nameRu) : code; };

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
  treasure: "Находка в руинах города {book}: знак шифра города {other}",
  trial_declared: "Команда «{team}» бросила вызов городу {book} команды «{other}»",
  trial_queued: "Команда «{team}» встала в очередь на город {book} команды «{other}»",
  trial_started: "Вызов команды «{team}» городу {book} команды «{other}» начался",
  trial_defense: "Вызов команды «{team}» городу {book} команды «{other}» проверен: пошло время ответа",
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
  // Полнота летописи (решение владельца 01.11): события, которые раньше шли только уведомлениями.
  trial_submitted: "Вызов городу {book} отправлен на проверку: {verses} стихов",
  answer_submitted: "Ответ за город {book} отправлен на проверку: {verses} стихов",
  trial_approved: "Вызов городу {book} одобрен: {verses} стихов. Капитан начинает испытание кнопкой «Испытать»",
  trial_entry_returned: "Запись {side} за город {book} возвращена администратором: {ref}{comment}",
  trial_dropped: "Вызов городу {book} снят из очереди: {why}",
  defense_doubled: "Защита города {book} удвоена: мир нарушен в игре из двух команд, каждый стих хранителей в ответе считается за два",
  // Усталость отменена 07.11; текст — для старых записей.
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
  member_rejoined: "{user} из выбывшей команды «{team}» вступил(а) в команду по приглашению",
  member_moved: "Администратор перевёл вас в команду «{team}»",
  wall_block_submitted: "{user} сдал(а) блок стены города {book}: {ref}",
  wall_block_approved: "Блок стены города {book} принят: {ref}. Толщина стены — {n} стихов",
  wall_block_returned: "Блок стены города {book} возвращён администратором: {ref}{comment}",
  wall_applied: "Стена города {book} легла в ответ: зачтено {n} стихов{burnt}",
  wall_scouted: "{user} разведал(а) стену города {book}: {result}",
  wall_repair_submitted: "{user} сдал(а) починку блока стены города {book}: {part} из {ref}",
  wall_block_repaired: "Блок стены города {book} починен: {ref}. Толщина стены — {n} стихов",
  wreck_appeared: "Разбитый бурей корабль просит помощи: срочное задание «{deed}»",
  wreck_submitted: "{user} сдал(а) срочное задание «{deed}» с разбитого корабля",
  wreck_rewarded: "Капитан корабля отблагодарил команду за «{deed}»: {cargo}",
  wreck_returned: "Срочное задание «{deed}» возвращено на доработку{comment}",
  wreck_sunk: "Корабль затонул, не дождавшись помощи: срочное задание «{deed}» закрыто",
  wall_cargo_laid: "{user} положил(а) в стену города {book} блок из груза корабля. Толщина стены — {n} стихов",
};
const ICON: Partial<Record<JournalKind, string>> = { trial_peace: "handshake", siege_peace: "handshake", peace_ended: "handshake", trade_proposed: "handshake", trade_countered: "handshake", trade_done: "city", trade_cancelled: "x", deed_submitted: "send", deed_approved: "check", deed_returned: "back", deed_assigned: "user-plus", deed_assign_declined: "x", order_solved: "lock", task_solved: "book", city_captured: "city", ruins_taken: "city", treasure: "star", trial_declared: "wave", trial_queued: "list", trial_started: "wave", trial_defense: "wave", trial_repelled: "flag", trial_won: "trophy", trial_burnt: "clock", siege_declared: "scroll", siege_won: "trophy", siege_repelled: "flag", passage_granted: "handshake", passage_denied: "x", sea_landed: "ship", penalty: "alert", role_changed: "user", capital_moved: "crown", peace_offered: "handshake", peace_made: "handshake", peace_broken: "alert", peace_violated: "alert", ally_requested: "shield", ally_joined: "shield", ally_declined: "x", visit_submitted: "send", visit_approved: "check", visit_rejected: "alert", visit_expired: "clock", chronicle: "scroll", game_finished: "trophy",
  trial_submitted: "send", answer_submitted: "send", trial_approved: "check", trial_entry_returned: "back", trial_dropped: "x", defense_doubled: "shield", city_fatigue: "clock", city_approached: "users", city_locked: "lock",
  passage_requested: "handshake", passage_given: "check", passage_refused: "x", passage_expired: "clock", trade_rejected: "x", support_answered: "mail", ship_ready: "ship", deed_released: "back",
  deeds_frozen: "alert", deeds_unfrozen: "check", member_left: "users", member_joined: "users", member_moved: "users", member_rejoined: "users", wall_block_submitted: "wall", wall_block_approved: "wall", wall_repair_submitted: "wall", wall_block_repaired: "wall", wall_block_returned: "back", wall_applied: "wall", wall_scouted: "telescope", wreck_appeared: "ship", wreck_submitted: "send", wreck_rewarded: "ship", wreck_returned: "back", wreck_sunk: "ship", wall_cargo_laid: "wall" };

/** Текст записи: шаблон вида через словарь, код книги подставляется названием, служебные подстановки переводятся. */
export function journalLine(kind: JournalKind, vars: Record<string, string | number>): string {
  const v: Record<string, string | number> = { ...vars };
  if (typeof v.book === "string") v.book = bookName(v.book);
  if (typeof v.book2 === "string") v.book2 = bookName(v.book2);
  if (typeof v.other === "string" && kind === "treasure") v.other = bookName(v.other);
  // Служебные подстановки — сами шаблоны (например {winner} = «: победила команда «{team}»»): переводятся и заполняются теми же переменными.
  for (const k of ["capital", "who", "winner", "role", "term", "why", "side", "task", "reason", "answer", "result", "burnt", "cargo"]) if (typeof v[k] === "string" && v[k]) v[k] = t(v[k] as string, v);
  // Необязательные хвосты (комментарий, причина, сообщение): у старых записей их нет — пусто, а не «{comment}».
  for (const k of ["comment", "message", "reason", "task", "burnt", "who"]) if (v[k] === undefined) v[k] = "";
  return t(JOURNAL_TEXT[kind] ?? kind, v);
}

/** Летопись: свёрнуто шесть записей; раскрывается страницами по 60 (решение владельца 14.11). */
const FEED_FIRST = 6, FEED_PAGE = 60;
type FeedPage = { items: FeedItemDto[]; more?: boolean };
/** Порядок летописи, как на сервере: новые сверху, при равном времени — больший id раньше. */
const feedOrder = (a: FeedItemDto, b: FeedItemDto) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
/**
 * Свежая первая страница поверх уже раскрытого: всё, что новее её края, берётся только из неё (запись могла исчезнуть),
 * раскрытые ранее записи старше края остаются на месте.
 */
function mergeFeed(pool: FeedItemDto[], page: FeedItemDto[]): FeedItemDto[] {
  if (page.length === 0 || pool.length === 0) return [...page].sort(feedOrder);
  const sorted = [...page].sort(feedOrder), edge = sorted[sorted.length - 1]!, ids = new Set(page.map((i) => i.id));
  return [...sorted, ...pool.filter((i) => !ids.has(i.id) && feedOrder(edge, i) < 0)].sort(feedOrder);
}

/** Лента команды «Летопись» (до 21.09 — «Что случилось»): свои события и новости для всех команд. */
export function FeedSection({ gameId, version, onOpenTask }: { gameId: string; version: number; /** Запись о деле своей команды открывает лист дела (просьба владельца 25.10: у участников дела в летописи тоже нажимаются). */ onOpenTask?: (taskId: string) => void }) {
  const url = `/api/games/${gameId}/feed`;
  const [items, setItems] = useState<FeedItemDto[] | null>(() => { const r = ready<FeedPage>(url); return r ? mergeFeed([], r.items) : null; });
  // Есть ли что раскрывать дальше: сначала — по первой странице, после догрузки — по последней догруженной.
  const [firstMore, setFirstMore] = useState<boolean>(() => Boolean(ready<FeedPage>(url)?.more));
  const [olderMore, setOlderMore] = useState<boolean | null>(null);
  const [count, setCount] = useState(FEED_FIRST);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => apiReady<FeedPage>(url).then((r) => { setItems((prev) => mergeFeed(prev ?? [], r.items)); setFirstMore(Boolean(r.more)); }).catch(() => {}), [url]);
  useEffect(() => { void load(); }, [load, version]);
  const more = olderMore ?? firstMore;
  const total = items?.length ?? 0;
  /** «Показать ещё»: сначала вся первая страница (60), потом по 60 записей — пока не кончатся 15 дней летописи. */
  const next = count === FEED_FIRST ? FEED_PAGE : count + FEED_PAGE;
  // Небольшой остаток (личные записи сверх страницы) показывается сразу, отдельного нажатия ради него нет.
  const showsAll = !more && total <= next + FEED_PAGE / 2;
  async function expand() {
    const want = showsAll ? Math.max(next, total) : next;
    if (total >= want || !more || !items?.length) { setCount(want); return; }
    setBusy(true);
    try {
      const last = items[items.length - 1]!;
      const r = await api<FeedPage>(`${url}?beforeAt=${last.at}&beforeId=${encodeURIComponent(last.id)}`);
      setItems((prev) => { const have = new Set((prev ?? []).map((i) => i.id)); return [...(prev ?? []), ...r.items.filter((i) => !have.has(i.id))].sort(feedOrder); });
      setOlderMore(Boolean(r.more)); setCount(want);
    } catch { /* сеть: кнопка остаётся, можно нажать ещё раз */ }
    finally { setBusy(false); }
  }
  const shown = items ? items.slice(0, count) : [];
  const canExpand = total > count || more;
  return (
    <section className="section">
      {!items ? <LoadingState rows={2} /> : items.length === 0 ? <EmptyState inline icon="scroll" text={t("Пока тихо. Первые события — после первого дела.")} /> : (
        <ul className="feed">
          {shown.map((it) => (
            <li key={it.id} className={it.everyone && !it.mine ? "news" : it.personal ? "me" : ""}>
              <span className="ico"><Icon name={ICON[it.kind] ?? "info"} /></span>
              <div className="body">
                {it.kind === "chronicle" ? <details><summary>{t("Летопись недели")} · {fmtDate(it.at, { time: false })}</summary>{it.text.split("\n").map((l, i) => <p key={i} className="small">{l}</p>)}</details>
                  : it.taskId && it.mine && onOpenTask
                    ? <button type="button" className="linkish" onClick={() => onOpenTask(it.taskId!)} title={t("Открыть дело")}>{journalLine(it.kind, it.vars)} <Icon name="chevron-down" className="chev right" /></button>
                    : <span>{journalLine(it.kind, it.vars)}</span>}
                <span className="meta">{fmtDate(it.at)}{it.everyone && !it.mine ? ` · ${t("новость")}` : it.personal ? ` · ${t("только вам")}` : ""}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {items && canExpand && <p className="mt-2"><button type="button" className="ghost sm" disabled={busy} onClick={() => void expand()}>{showsAll ? t("Показать всё ({n})", { n: total }) : t("Показать ещё")}</button></p>}
      {items && !canExpand && olderMore === false && <p className="hint mt-2">{t("Это все записи за 15 дней.")}</p>}
    </section>
  );
}

export type ServiceTab = "service" | "awards";

/** Вкладки «Моего служения». Стоят в закреплённом верху панели раздела (страница команды), а не в самом разделе: при листании остаются на месте. */
export function ServiceTabs({ tab, onTab, swipeArea }: { tab: ServiceTab; onTab: (tab: ServiceTab) => void; swipeArea?: RefObject<HTMLElement | null> }) {
  return <Tabs items={[{ key: "service", label: t("Служение"), icon: "user" }, { key: "awards", label: t("Награды"), icon: "trophy" }]} value={tab} onChange={onTab} ariaLabel={t("Моё служение")} swipeArea={swipeArea} />;
}
/**
 * «Моё служение» (раскладка владельца 30.10): две вкладки. «Служение» — сводка участника с плиткой наград, ниже «Рейтинг
 * игроков» со значком числа наград у каждого (только для сведения, на место в рейтинге не влияет). «Награды» — серия дней,
 * свои значки и «Рейтинг наград игроков». Вкладку держит страница команды: кнопка наград над картой открывает «Награды».
 */
export function MyServiceSection({ gameId, version, awards, tab }: { gameId: string; version: number; awards: AwardsDto | null; tab: ServiceTab }) {
  const [s, setS] = useState<ServiceStatsDto | null>(() => ready<ServiceStatsDto>(`/api/games/${gameId}/my-service`));
  const [top, setTop] = useState<TopDto | null>(() => ready<TopDto>(`/api/games/${gameId}/top`));
  useEffect(() => { apiReady<ServiceStatsDto>(`/api/games/${gameId}/my-service`).then(setS).catch(() => {}); apiReady<TopDto>(`/api/games/${gameId}/top`).then(setTop).catch(() => {}); }, [gameId, version]);
  const awardsOf = new Map((awards?.members ?? []).map((m) => [m.userId, awardsTotal(m.awards)]));
  const myAwards = awards ? awardsTotal(awards.mine) : null;
  return (
    <section className="section">
      {tab === "service" && (<>
        {!s ? <LoadingState rows={1} /> : (
          <div className="service">
            <div className="svc-stat"><b>{s.deeds}</b><span>{plural(s.deeds, ["дело", "дела", "дел"]).replace(/^\d+\s*/, "")}</span></div>
            {/* Порядок как у значков в списке ниже (решение владельца 07.10): дела, районы, города, стихи; награды — с повторами (30.10). */}
            <div className="svc-stat"><b>{s.tasks}</b><span>{t("районов")}</span></div>
            <div className="svc-stat"><b>{s.cities}</b><span>{t("городов")}</span></div>
            <div className="svc-stat"><b>{s.verses}</b><span>{t("стихов")}</span></div>
            {s.trips > 0 && <div className="svc-stat"><b>{s.trips}</b><span>{t("переправ")}</span></div>}
            <div className="svc-stat"><b>{myAwards ?? "…"}</b><span>{t("наград")}</span></div>
          </div>
        )}
        {/* Общий список участников всех команд по очкам (решения владельца 30.09 и 07.10): все участники, не только десятка. */}
        {top && top.rows.length > 0 && (
          <div className="top-board">
            <h3><Icon name="star" />{t("Рейтинг игроков")}<Help>{t("Все команды вместе. Дело — 3 очка, город — 2, район и переправа — по 1, каждые 5 стихов — 1. Дела считаются и участникам групповых дел. Значки: свиток — дела, карта — районы, город — города, книга — стихи, кубок — награды (на место не влияют).")}</Help></h3>
            <ol className="top-list">
              {[...top.rows, ...(top.me && top.me.rank > top.rows.length ? [top.me] : [])].map((r) => (
                <li key={r.userId} className={top.me?.userId === r.userId ? "me" : ""}>
                  <span className="rank">{r.rank}</span>
                  {/* Вложенные аватарки (решение владельца 15.11): герб команды — маленьким значком на углу аватарки игрока; нажатие открывает игрока. */}
                  <span className="av-nest"><UserAvatar name={r.name} avatarId={r.userAvatarId} userId={r.userId} /><TeamAvatar name={r.team} color={r.color} avatarId={r.avatarId} size="sm" title={r.team} zoom={false} /></span>
                  <span className="body">
                    <span className="name">{r.name}{top.me?.userId === r.userId ? ` · ${t("это вы")}` : ""}</span>
                    {/* Значки вместо слов (решение владельца 07.10): дела, районы, города, стихи; число наград — для сведения (30.10). */}
                    <span className="meta chips"><Chip icon="scroll" title={t("Дел")}>{r.deeds}</Chip><Chip icon="map" title={t("Районов")}>{r.tasks}</Chip><Chip icon="city" title={t("Городов")}>{r.cities}</Chip><Chip icon="book" title={t("Стихов")}>{r.verses}</Chip>{awardsOf.has(r.userId) && <Chip icon="trophy" tone="accent" title={t("Наград")}>{awardsOf.get(r.userId)}</Chip>}</span>
                  </span>
                </li>
              ))}
            </ol>
            {top.total > top.rows.length && <p className="muted small">{t("Всего участников: {n}", { n: top.total })}</p>}
          </div>
        )}
      </>)}
      {tab === "awards" && (!awards ? <LoadingState rows={2} /> : (<>
        <MyAwardsBlock data={awards} />
        <AwardRating
          title={t("Рейтинг наград игроков")}
          help={t("Все участники игры по числу наград с повторами. Строку значков можно листать. Нажмите значок — условие и дата.")}
          empty={t("Наград пока нет.")}
          rows={awards.members.map((m) => {
            const tm = awards.teams.find((x) => x.id === m.teamId);
            return { key: m.userId, name: m.name, awards: m.awards, me: m.userId === awards.userId, tag: m.userId === awards.userId ? t("это вы") : undefined, who: <>{tm && <TeamAvatar name={tm.name} color={tm.color} avatarId={tm.avatarId} size="sm" title={tm.name} teamId={tm.id} />}<UserAvatar name={m.name} avatarId={m.avatarId} size="sm" userId={m.userId} /></> };
          })} />
      </>))}
    </section>
  );
}

/** Администратор: доска активности участников. На телефоне (решение владельца 25.10) — строки с аватаром и значками-счётчиками вместо таблицы на восемь колонок. */
export function ActivityBoard({ gameId, version }: { gameId: string; version: number }) {
  const [rows, setRows] = useState<ActivityRowDto[] | null>(() => ready<{ rows: ActivityRowDto[] }>(`/api/games/${gameId}/activity`)?.rows ?? null);
  const narrow = useMediaQuery("(max-width: 640px)");
  useEffect(() => { apiReady<{ rows: ActivityRowDto[] }>(`/api/games/${gameId}/activity`).then((r) => setRows(r.rows)).catch(() => {}); }, [gameId, version]);
  if (!rows) return <LoadingState rows={2} />;
  if (rows.length === 0) return <EmptyState inline icon="users" text={t("Участников пока нет.")} />;
  if (narrow) return (
    <div className="act-list">
      {rows.map((r, i) => (
        <div key={r.userId} className="act-row">
          <span className="rank">{i + 1}</span>
          <UserAvatar name={r.displayName || r.nickname} avatarId={r.userAvatarId} size="sm" userId={r.userId} />
          <div className="who">
            <div className="line"><span className="name">{r.displayName || r.nickname}</span><TeamAvatar name={r.team} color={r.color} avatarId={r.avatarId} size="sm" teamId={r.teamId} /></div>
            <div className="line chips">
              <StatChip icon="scroll" label={t("Дела")} value={r.deeds} /><StatChip icon="pin" label={t("Районы")} value={r.tasks + r.orders} /><StatChip icon="book" label={t("Стихи")} value={r.verses} /><StatChip icon="city" label={t("Города")} value={r.cities} />
              <span className="muted small">{r.lastActiveAt ? fmtDate(r.lastActiveAt) : "—"}</span>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
  return (
    <div className="scroll">
      <table className="table activity">
        <thead><tr><th>#</th><th>{t("Участник")}</th><th>{t("Команда")}</th><th>{t("Дела")}</th><th>{t("Районы")}</th><th>{t("Стихи")}</th><th>{t("Города")}</th><th>{t("Последняя активность")}</th></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.userId}>
              <td>{i + 1}</td>
              <td><span className="person"><UserAvatar name={r.displayName || r.nickname} avatarId={r.userAvatarId} size="sm" userId={r.userId} /><span className="name">{r.displayName || r.nickname}</span></span></td>
              <td><TeamAvatar name={r.team} color={r.color} avatarId={r.avatarId} size="sm" withName teamId={r.teamId} /></td>
              <td>{r.deeds}</td><td>{r.tasks + r.orders}</td><td>{r.verses}</td><td>{r.cities}</td>
              <td className="muted small">{r.lastActiveAt ? fmtDate(r.lastActiveAt) : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Администратор: журнал событий и кнопка летописи. */
export function JournalAdmin({ gameId, version, active, onShowOnMap }: { gameId: string; version: number; active: boolean; /** Кнопка карты в отчёте по делу (просьба владельца 20.10): карта центрируется на стороне дела. */ onShowOnMap?: (f: { teamId: string; taskId: string; fromKey: string; toKey: string }) => void }) {
  const { notify, confirm } = useUi();
  type JournalResp = { items: Array<FeedItemDto & { teamId: string | null }>; teams: Array<{ id: string; name: string; color: string; avatarId?: string | null }> };
  const first = ready<JournalResp>(`/api/games/${gameId}/journal`);
  const [items, setItems] = useState<Array<FeedItemDto & { teamId: string | null }> | null>(first?.items ?? null);
  const [teams, setTeams] = useState<Array<{ id: string; name: string; color: string; avatarId?: string | null }>>(first?.teams ?? []);
  const load = useCallback(() => apiReady<JournalResp>(`/api/games/${gameId}/journal`).then((r) => { setItems(r.items); setTeams(r.teams); }).catch(() => {}), [gameId]);
  useEffect(() => { void load(); }, [load, version]);
  const teamOf = (id: string | null) => teams.find((tm) => tm.id === id);
  /** Отчёт по делу из летописи (решение владельца 30.09): запись о сдаче, одобрении или возврате нажимается. */
  const [reportId, setReportId] = useState<string | null>(null);
  return (
    <div className="card">
      {reportId && <TaskReportSheet gameId={gameId} taskId={reportId} closed={!active} onClose={() => setReportId(null)} onShowOnMap={onShowOnMap ? (f) => { setReportId(null); onShowOnMap(f); } : undefined} />}
      <div className="card-head">
        <h2><span className="ico"><Icon name="scroll" /></span>{t("Журнал событий")}<Help>{t("Все события игры по порядку: дела, города, испытания, мир, визиты. Нажатие на запись о сдаче открывает отчёт.")}</Help></h2>
      </div>
      {!items ? <LoadingState rows={2} /> : items.length === 0 ? <EmptyState inline icon="scroll" text={t("Событий пока нет.")} /> : (
        <ul className="feed compact">
          {items.slice(0, 80).map((it) => { const tm = teamOf(it.teamId); return (
            <li key={it.id} className={it.everyone ? "news" : ""}>
              <span className="ico"><Icon name={ICON[it.kind] ?? "info"} /></span>
              <div className="body">
                {it.taskId
                  ? <button type="button" className="linkish" onClick={() => setReportId(it.taskId!)} title={t("Открыть отчёт")}>{journalLine(it.kind, it.vars)} <Icon name="chevron-down" className="chev right" /></button>
                  : <span>{it.kind === "chronicle" ? it.text.split("\n")[0] : journalLine(it.kind, it.vars)}</span>}
                <span className="meta">{fmtDate(it.at)}{tm ? ` · ${tm.name}` : ""}{it.everyone ? ` · ${t("всем командам")}` : ""}</span>
              </div>
            </li>
          ); })}
        </ul>
      )}
    </div>
  );
}

/**
 * Куда ведёт «К игре» из книги сезона и летописи (решение владельца 03.12: «кнопка к игре ничего не открывает»): администратору —
 * на страницу игры, участнику — на карту его команды (в завершённой игре она открывается только для просмотра). Роль берётся из
 * состава игры: он отвечает и участнику, и администратору, в отличие от страницы администратора (там участнику — отказ).
 */
export function useGameHome(id: string): string | null {
  const url = `/api/games/${id}/teams`;
  // Пока роль неизвестна (ни в памяти, ни в ответе), ссылки нет: верная для администратора и для участника — разные.
  const [admin, setAdmin] = useState<boolean | null>(() => ready<{ isAdmin: boolean }>(url)?.isAdmin ?? null);
  useEffect(() => { let alive = true; apiReady<{ isAdmin: boolean }>(url, { join: true }).then((r) => { if (alive) setAdmin(r.isAdmin); }).catch(() => { if (alive) setAdmin((a) => a ?? false); }); return () => { alive = false; }; }, [url]);
  return admin === null ? null : admin ? `/games/${id}` : `/games/${id}/team?karta=1`;
}

/**
 * «К игре» книги сезона — настоящая кнопка (замечание владельца 03.12: «должна быть кнопка нормальная, крупная к игре»):
 * залитая, со значком карты, не ниже зоны нажатия; внизу книги — во всю ширину. Пока роль не известна — неактивная,
 * а не ссылка, которая могла бы привести не туда.
 */
function GameBack({ to, block = false }: { to: string | null; block?: boolean }) {
  const cls = "btn" + (block ? " block" : "");
  return to ? <Link to={to} className={cls}><Icon name="map" />{t("К игре")}</Link> : <span className={cls} aria-disabled="true"><Icon name="map" />{t("К игре")}</span>;
}

/** «Книга сезона»: страница для показа и печати. */
export function SeasonBookPage() {
  const { id = "" } = useParams();
  const home = useGameHome(id);
  const [book, setBook] = useState<SeasonBookDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api<SeasonBookDto>(`/api/games/${id}/season-book`).then(setBook).catch((e) => setError(e instanceof ApiError ? e.message : t("Ошибка сети"))); }, [id]);
  if (error) return <div className="season-book"><GameBack to={home} /><p className="error">{error}</p></div>;
  if (!book) return <div className="season-book"><LoadingState rows={4} /></div>;
  const winner = book.standings.find((s) => s.teamId === book.game.winnerTeamId);
  const kinds: JournalKind[] = ["trial_declared", "trial_defense", "trial_repelled", "trial_won", "trial_burnt", "siege_declared", "siege_won", "siege_repelled", "peace_made", "peace_broken", "peace_violated", "ally_joined", "city_captured", "ruins_taken", "visit_rejected", "visit_expired"];
  const events = book.events.filter((e) => kinds.includes(e.kind));
  const chronicles = book.events.filter((e) => e.kind === "chronicle");
  return (
    <div className="season-book">
      <div className="no-print">
        <GameBack to={home} />
        <div className="page-head">
          <h1><span className="ico"><Icon name="book" /></span>{t("Книга сезона")}</h1>
          <button type="button" className="btn secondary" onClick={() => window.print()}><Icon name="printer" />{t("Печать")}</button>
        </div>
        <p className="hint">{t("Итоги для показа на собрании. Кнопка «Печать» — для бумаги.")}</p>
      </div>
      <header className="book-head">
        <h1>{book.game.name}</h1>
        <div className="dates">{book.game.startedAt ? fmtDate(book.game.startedAt, { time: false }) : ""}{book.game.finishedAt ? ` — ${fmtDate(book.game.finishedAt, { time: false })}` : ` — ${t("идёт")}`}</div>
        {winner && <div className="winner"><Icon name="trophy" /> {t("Победила команда")} «{winner.name}»</div>}
      </header>
      <section>
        <h2>{t("Положение команд")}</h2>
        <ol className="book-standings">
          {book.standings.map((s, i) => <li key={s.teamId}><span className="rank">{i + 1}</span><TeamAvatar name={s.name} color={s.color} avatarId={s.avatarId} size="sm" withName teamId={s.teamId} /><span className="meta">{plural(s.cities, ["город", "города", "городов"])} · {plural(s.deedsApproved, ["дело", "дела", "дел"])}{s.status === "defeated" ? ` · ${t("выбыла")}` : ""}</span></li>)}
        </ol>
      </section>
      {book.teams.map((tm) => (
        <section key={tm.id} className="book-team">
          <h2><TeamAvatar name={tm.name} color={tm.color} avatarId={tm.avatarId} size="sm" withName teamId={tm.id} /></h2>
          <div className="book-cols">
            <div>
              <h3>{t("Участники")}</h3>
              <ul className="plain">{tm.members.map((m) => <li key={m.userId}><b>{m.name}</b>{m.role === "CAPTAIN" ? ` · ${t("капитан")}` : m.role === "DEPUTY" ? ` · ${t("заместитель")}` : ""} — {t("дел: {a}, районов: {b}, стихов: {c}", { a: m.deeds, b: m.tasks + m.orders, c: m.verses })}</li>)}</ul>
            </div>
            <div>
              <h3>{t("Города")}</h3>
              {tm.cities.length === 0 ? <p className="muted">{t("Городов нет.")}</p> : <ul className="plain">{tm.cities.map((c) => <li key={c.nodeKey}>{bookName(c.book)}{c.isCapital ? ` · ${t("столица")}` : ""} <span className="muted">{fmtDate(c.capturedAt, { time: false })}</span></li>)}</ul>}
            </div>
          </div>
          <h3>{t("Дела")} <span className="muted">({tm.deeds.length})</span></h3>
          {tm.deeds.length === 0 ? <p className="muted">{t("Принятых дел нет.")}</p> : <ul className="plain deeds">{tm.deeds.map((d, i) => <li key={i}>{d.title} <span className="muted">· {fmtDate(d.decidedAt, { time: false })}{d.by.length ? ` · ${d.by.join(", ")}` : ""}</span></li>)}</ul>}
        </section>
      ))}
      {events.length > 0 && (
        <section>
          <h2>{t("Испытания и события")}</h2>
          <ul className="plain">{events.map((e) => <li key={e.id}><span className="muted">{fmtDate(e.at, { time: false })}</span> — {journalLine(e.kind, e.vars)}</li>)}</ul>
        </section>
      )}
      {chronicles.length > 0 && (
        <section>
          <h2>{t("Летописи недель")}</h2>
          {chronicles.map((c) => <div key={c.id} className="book-chronicle"><div className="muted">{fmtDate(c.at, { time: false })}</div>{c.text.split("\n").map((l, i) => <p key={i}>{l}</p>)}</div>)}
        </section>
      )}
      <div className="no-print actions"><GameBack to={home} block /></div>
    </div>
  );
}

