import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Picker } from "../components/Picker";
import { api, ApiError, apiReady, ready, type BattleDto, type BattleStatus, type BookTextDto, type DaytimeDto, type PassageDto, type WarDto } from "../lib/api";
import { useUi } from "../lib/ui";
import { t } from "../lib/i18n";
import { fmtDate, fmtLeft, plural } from "../lib/format";
import { Icon } from "../components/Icon";
import { NightNote } from "../components/NightNote";
import { Chip, type ChipTone } from "../components/Chip";
import { Help, HelpPopup } from "../components/Help";
import { LinksField } from "../components/LinksField";
import { TrialFlow } from "./TrialFlow";
import { BookMap } from "./BookMap";

/** Статусы испытания: средний род, единая палитра (DESIGN.md §1, §3). */
export const BATTLE_STATUS: Record<BattleStatus, string> = { get QUEUED() { return t("в очереди"); }, get ATTACK() { return t("вызов"); }, get DEFENSE() { return t("ответ"); }, get WON() { return t("город перешёл"); }, get REPELLED() { return t("город устоял"); }, get EXPIRED() { return t("вызов не завершён"); }, get CANCELLED() { return t("отменено"); } };
/** Участник команды для выбора «Отметить за» (решение владельца 07.11). */
export interface ForMember { userId: string; name: string }

export function battleTone(s: BattleStatus, attacker: boolean): ChipTone {
  switch (s) {
    case "ATTACK": return "info";
    case "DEFENSE": return "warn";
    case "WON": return attacker ? "ok" : "bad";
    case "REPELLED": return attacker ? "bad" : "ok";
    case "EXPIRED": return "bad";
    default: return "neutral";
  }
}
/** Наш ход: претенденты во время вызова, хранители во время ответа — пока не отправили на проверку. */
export const isMyTurn = (b: BattleDto, teamId: string) => (b.attacker.id === teamId && b.status === "ATTACK" && (!b.attackDoneAt || isLaunching(b))) || (b.defender.id === teamId && b.status === "DEFENSE" && !b.defenseDoneAt);
/** Вызов одобрен, атака ещё не начата: ход капитана претендентов — нажать «Атаковать» (решение владельца 01.11). */
export const isLaunching = (b: BattleDto) => b.status === "ATTACK" && Boolean(b.attackApprovedAt) && !b.attackLaunchedAt;
export function leftText(deadline: string | null, now: number): string {
  if (!deadline) return "";
  const ms = Date.parse(deadline) - now;
  return ms <= 0 ? t("время вышло") : fmtLeft(ms);
}
const verses = (n: number) => plural(n, ["стих", "стиха", "стихов"]);

/**
 * Испытание города в попапе: уровень испытания, вызов (ставка — сколько стихов команда выучит
 * в сумме по участникам), карточки идущих испытаний, прошлые.
 */
export function WarSection({ gameId, nodeKey, teamId, isCaptain, canAlly = isCaptain, version, onChanged, members, meId, canFor }: { gameId: string; nodeKey: string; teamId: string; isCaptain: boolean; /** Отметка стихов за участника (07.11): состав команды, кто я, можно ли (капитан, заместитель, летописец). */ members?: ForMember[]; meId?: string; canFor?: boolean; /** Кто просит о защитном союзе и отвечает на просьбу: капитан, заместитель, посол. */ canAlly?: boolean; version: number; onChanged: () => void }) {
  const { confirm, notify } = useUi();
  // Раздел открывается сразу с прежним ответом, свежий его подменит (ревизия скорости, этап 2).
  const warUrl = `/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}/war`;
  const [war, setWar] = useState<WarDto | null>(() => ready<WarDto>(warUrl));
  const [bid, setBid] = useState<number | "">(() => ready<WarDto>(warUrl)?.minBid ?? "");
  /** Ставку из прежнего ответа игрок не менял: свежий минимум её подменит. */
  const bidTouched = useRef(false);
  /** Свежий ответ уже пришёл: до него вызов не бросить — минимальная ставка в прежнем ответе могла быть другой. */
  const [fresh, setFresh] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  // Раз в минуту — страховка к событиям. Раньше у эффекта не было списка зависимостей: часы ниже перерисовывают блок каждую
  // секунду, таймер каждую секунду заводился заново и не срабатывал никогда (ревизия 15.11).
  const loadRef = useRef<() => unknown>(() => undefined);
  useEffect(() => { const tm = setInterval(() => void loadRef.current(), 60_000); return () => clearInterval(tm); }, []);
  const load = () => apiReady<WarDto>(warUrl).then((w) => { setWar(w); setFresh(true); setError(null); if (!bidTouched.current) setBid(w.minBid); }).catch((e) => setError(e instanceof ApiError ? e.message : t("Ошибка сети")));
  loadRef.current = load;
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [gameId, nodeKey, version]);
  useEffect(() => { const tm = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(tm); }, []);
  if (!war) return error ? <p className="error" role="alert">{error}</p> : null;

  async function declare() {
    if (!war || bid === "") return;
    // Вызов при мире нарушает его (решение владельца 22.10): предупреждение в подтверждении.
    // Чем кончится нарушение, говорит сервер: союзник — при трёх командах и больше, ×2 — только мир на срок в игре
    // из двух команд; мир без срока защиту не удваивает (решение владельца 29.11). Ответ без этих полей — прежний текст.
    const until = war.peace?.until ? t(" до {date}", { date: fmtDate(war.peace.until, { time: false }) }) : "";
    const peaceWarn = !war.peace ? ""
      : (war.peace.defenseFactor === undefined ? t("Это нарушит мир с хранителями{until}: мир кончится, все команды узнают об этом, а хранители смогут позвать на защиту другую команду, а если команд в игре две — каждый стих хранителей в ответе будет считаться за два.", { until })
        : war.peace.allyCall ? t("Это нарушит мир с хранителями{until}: мир кончится, все команды узнают об этом, а хранители смогут позвать на защиту другую команду.", { until })
        : war.peace.defenseFactor >= 2 ? t("Это нарушит мир с хранителями{until}: мир кончится, все команды узнают об этом, а каждый стих хранителей в ответе будет считаться за два.", { until })
        : t("Это нарушит мир с хранителями{until}: мир кончится, все команды узнают об этом.", { until })) + " ";
    const ok = await confirm(peaceWarn + t("Команда обязуется выучить ровно {n} в сумме по участникам: лишние стихи не считаются. Игра выдаст случайный отрывок; с этого момента идёт время вызова, не больше {d} дней.", { n: verses(bid), d: war.attackDays ?? 14 }), { title: war.peace ? t("Нарушить мир и испытать город со ставкой {n}?", { n: verses(bid) }) : t("Испытать город со ставкой {n}?", { n: verses(bid) }), okLabel: war.peace ? t("Нарушить мир") : t("Испытать город"), danger: true });
    if (!ok) return;
    setBusy(true); setError(null);
    try {
      const r = await api<{ status: string }>(`/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}/war`, { method: "POST", body: JSON.stringify({ bid }) });
      notify(r.status === "QUEUED" ? t("Вы в очереди: испытание города уже идёт") : t("Вызов брошен: отрывок выдан"));
      await load(); onChanged();
    } catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); }
    finally { setBusy(false); }
  }

  const active = war.battles.filter((b) => b.status === "QUEUED" || b.status === "ATTACK" || b.status === "DEFENSE");
  const past = war.battles.filter((b) => !active.includes(b)).slice(0, 3);
  const siege = war.siege;
  const activeSiege = siege?.list.find((s) => s.status === "ACTIVE") ?? null;
  async function declareSiege() {
    if (!siege) return;
    const ok = await confirm(t("{d} дней обе команды делают дела из списка игры; за каждое одобренное — баллы. У кого больше к сроку, тот владеет городом; при равенстве город остаётся у хранителей.", { d: siege.days }), { title: t("Объявить осаду делами?"), okLabel: t("Объявить осаду"), danger: true });
    if (!ok) return;
    setBusy(true); setError(null);
    try { await api(`/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}/siege`, { method: "POST" }); notify(t("Осада объявлена: считаются дела обеих команд")); await load(); onChanged(); }
    catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); }
    finally { setBusy(false); }
  }
  return (
    <div className="war">
      <h3>{t("Испытание города")}</h3>
      <p className="muted small">{t("Уровень испытания: {n}", { n: verses(war.defenseLevel) })}{war.bookVerses ? ` · ${t("в книге {n}", { n: verses(war.bookVerses) })}` : ""}<Help>{t("Уровень — сколько стихов нужно превзойти: ставка, которой город взяли, или сумма, которой хранители отбились. Если из города давно не делали дел, уровень убывает. Новая ставка — не меньше минимума.")}</Help></p>
      {war.locked && <div className="note info"><Icon name="lock" /><span>{t("Город закреплён до {date}: хранители выучили всю книгу каждым участником.", { date: war.lockedUntil ? fmtDate(war.lockedUntil) : "" })}</span></div>}
      {error && <p className="error" role="alert">{error}</p>}
      {war.canDeclare && (
        <div className="declare">
          {war.peace && <div className="note warn"><Icon name="alert" /><span>{t("У вас мир с хранителями этого города{until}: вызов нарушит его.", { until: war.peace.until ? t(" до {date}", { date: fmtDate(war.peace.until, { time: false }) }) : "" })}</span></div>}
          <div className="field">
            <label htmlFor="war-bid">{t("Ставка, стихов")}</label>
            <div className="row nowrap">
              <input id="war-bid" type="number" inputMode="numeric" min={war.minBid} max={war.maxBid ?? undefined} value={bid} onChange={(e) => { bidTouched.current = true; setBid(e.target.value === "" ? "" : Number(e.target.value)); }} />
              <button type="button" disabled={busy || !fresh || bid === "" || bid < war.minBid || (war.maxBid != null && bid > war.maxBid)} onClick={() => void declare()}><Icon name="wave" />{t("Сделать вызов")}</button>
            </div>
            <p className="hint">{t("минимум {n}", { n: war.minBid })}{war.maxBid != null ? ` · ${t("максимум {n}: хранители ({m}) не ответят больше", { n: war.maxBid, m: plural(war.ownerMembers ?? 0, ["участник", "участника", "участников"]) })}` : ""}{war.penalty ? ` · ${t("включая штраф {n} за незавершённые вызовы", { n: war.penalty })}` : ""}{war.queue > 0 ? ` · ${t("в очереди уже {n}", { n: war.queue })}` : ""}</p>
          </div>
          <details className="disclose sm">
            <summary><Icon name="help" />{t("Как проходит испытание")}<Icon name="chevron-down" className="chev" /></summary>
            <div className="stack-sm small muted">
              <p>{t("Ставка — сколько стихов команда выучит в сумме по участникам: каждый учит свою часть или весь отрывок. Отрывок выберет игра. Вызов состоит ровно из ставки: лишние стихи не считаются.")}</p>
              <p>{t("Каждый отмечает выученные стихи и прикладывает ссылку на видео. Когда сумма набрана, капитан отправляет вызов на проверку администратору. Время на проверке не считается.")}</p>
              <p>{t("Хранителям даётся столько же времени, сколько прошло у претендентов по часам, вместе с ночью, но ночью и в шторм таймер хранителей стоит. Они выбирают отрывок из книги и учат не меньше стихов. Стихи этой книги, выученные раньше, и блоки стены засчитываются им сами. Ничья — в пользу хранителей.")}</p>
              <p>{t("Не завершённый за {d} дней вызов сгорает, и следующая ставка на этот город для команды растёт на {p} стихов.", { d: war.attackDays ?? 14, p: war.burnPenalty ?? 5 })}</p>
            </div>
          </details>
        </div>
      )}
      {!war.canDeclare && war.reason && !active.length && <p className="muted small mt-2">{war.reason}</p>}
      {siege?.available && !activeSiege && siege.canDeclare && isCaptain && (
        <div className="actions mt-2"><button type="button" disabled={busy} onClick={() => void declareSiege()}><Icon name="scroll" />{t("Объявить осаду делами")}</button></div>
      )}
      {siege?.available && !activeSiege && !siege.canDeclare && siege.reason && <p className="muted small mt-2">{siege.reason}</p>}
      {activeSiege && (
        <div className="battle defense">
          <div className="row between nowrap">
            <div className="grow"><div className="strong"><Icon name="scroll" /> {t("Осада делами")}<Help>{t("Считаются любые дела из списка игры, одобренные за время осады; при равенстве город остаётся у хранителей.")}</Help></div><div className="muted small">{activeSiege.mine === "ATTACK" ? t("Вы — претенденты, против «{team}»", { team: activeSiege.defender?.name ?? "" }) : t("Вы — хранители, осада от «{team}»", { team: activeSiege.attacker?.name ?? "" })}</div></div>
            <Chip tone="warn">{t("до {d}", { d: fmtDate(activeSiege.endsAt, { time: false }) })}</Chip>
          </div>
          <p className="muted small mt-2">{t("Баллы за одобренные дела: претенденты {a} · хранители {d}. Осталось {t}.", { a: activeSiege.attackerPoints, d: activeSiege.defenderPoints, t: leftText(activeSiege.endsAt, now) })}</p>
        </div>
      )}
      {active.map((b) => <BattleCard key={b.id} gameId={gameId} b={b} teamId={teamId} isCaptain={isCaptain} canAlly={canAlly} now={now} daytime={war.daytime} members={members} meId={meId} canFor={canFor} onChanged={() => { void load(); onChanged(); }} />)}
      {past.length > 0 && (
        <ul className="list mt-3">
          {past.map((b) => <li key={b.id} className="past"><div className="main"><span className="muted small">{fmtDate(b.declaredAt, { time: false })} · {b.attacker.name} → {b.defender.name} · {verses(b.bid)}</span><TrialFlow b={b} teamId={teamId} compact /></div><Chip tone={battleTone(b.status, b.attacker.id === teamId)}>{BATTLE_STATUS[b.status]}</Chip></li>)}
        </ul>
      )}
    </div>
  );
}

/** Карточка идущего испытания: отрывок с отметками по стихам, ссылки, суммы, отправка капитаном. */
export function BattleCard({ gameId, b, teamId, isCaptain, canAlly = isCaptain, now, daytime, onChanged, members, meId, canFor }: { gameId: string; b: BattleDto; teamId: string; isCaptain: boolean; /** Отметка стихов за участника (07.11). */ members?: ForMember[]; meId?: string; canFor?: boolean; /** Капитан, заместитель или посол: просит о защитном союзе и отвечает на просьбу. */ canAlly?: boolean; now: number; /** Время суток игры (решение владельца 03.10): ночью испытание ждёт утра, вызов отправляют только утром. */ daytime?: DaytimeDto; onChanged: () => void }) {
  const { confirm, notify } = useUi();
  const attacker = b.attacker.id === teamId;
  // Союзник хранителей (решение владельца 22.10): третья команда, которую позвали после нарушения мира. Учит стихи ответа, но не отправляет его.
  const ally = !attacker && b.defender.id !== teamId && Boolean(b.myAlliance);
  const allyActive = ally && b.myAlliance?.status === "ACTIVE";
  const launching = attacker && isLaunching(b);
  /** Учим и отправляем: наш ход без окна «Атаковать» (там стихи уже приняты). */
  const myTurn = (isMyTurn(b, teamId) && !launching) || (allyActive && b.status === "DEFENSE" && !b.defenseDoneAt);
  const [error, setError] = useState<string | null>(null);
  const [bid, setBid] = useState(b.bid);
  const [asking, setAsking] = useState(false);
  const live = b.status === "QUEUED" || b.status === "ATTACK" || b.status === "DEFENSE";
  const need = attacker ? b.bid : b.defenseNeed ?? b.bid;
  const sum = attacker ? b.attackSum : b.defenseSum;
  const approved = attacker ? b.attackApproved : b.defenseApproved;
  /** Защита ×2 (решение владельца 29.11): каждый стих хранителей в ответе считается за два; sum, approved и need — уже зачтённые. */
  const mul = attacker ? 1 : Math.max(1, b.defenseFactor ?? 1);
  /** Правило экрана при множителе: что игрок имеет и должен сделать — настоящие стихи; зачтённые — только в сравнении с потребностью («зачтено X из N»). */
  const learnedN = attacker || mul === 1 ? sum : b.defenseLearned ?? Math.round(sum / mul);
  const approvedN = attacker || mul === 1 ? approved : b.defenseLearnedApproved ?? Math.round(approved / mul);
  const needReal = mul === 1 ? need : b.defenseNeedReal ?? Math.ceil(need / mul);
  const passage = attacker ? b.passage : b.defensePassage;
  /** Стена в расчёте ответа (решение владельца 06.11): пока выученного меньше ставки, строка «выучено + стена = … из …». */
  const wall = !attacker && b.status === "DEFENSE" && !b.defenseDoneAt && b.wall && b.wall.verses > 0 ? b.wall : null;
  /** Стена в зачтённых стихах (для сравнения с потребностью) и настоящие: сколько ляжет в ответ и сколько останется в стене. */
  const wallScore = (wall?.verses ?? 0) * mul;
  const wallUse = wall ? Math.min(wallScore, Math.max(0, need - sum)) : 0;
  const wallUseReal = wall ? Math.min(wall.verses, Math.ceil(Math.max(0, need - sum) / mul)) : 0;
  const wallGap = Math.max(0, need - sum - wallScore);
  const wallGapReal = Math.ceil(wallGap / mul);
  const night = daytime?.phase === "night", storm = Boolean(daytime?.storm?.active);
  /** Отправить на проверку и начать атаку: ночью и в шторм нельзя (утреннего окна для вызова больше нет — решение владельца 01.11). */
  const canSend = !night && !storm;

  async function raise() {
    try { await api(`/api/games/${gameId}/battles/${b.id}/bid`, { method: "POST", body: JSON.stringify({ bid }) }); notify(t("Ставка обновлена")); onChanged(); }
    catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); }
  }
  async function submit() {
    const ok = await confirm(attacker ? t("Выучено {a} из {b}. После отправки добавлять стихи нельзя; время вызова остановится.", { a: sum, b: need }) : mul > 1 ? t("Зачтено {a} из {b}. После отправки добавлять стихи нельзя.", { a: sum, b: need }) : t("Выучено {a} из {b}. После отправки добавлять стихи нельзя.", { a: sum, b: need }), { title: attacker ? t("Отправить вызов на проверку?") : t("Отправить ответ на проверку?"), okLabel: t("Отправить") });
    if (!ok) return;
    try { await api(`/api/games/${gameId}/battles/${b.id}/submit`, { method: "POST" }); notify(t("Отправлено на проверку администратору")); onChanged(); }
    catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); }
  }

  async function launch() {
    const ok = await confirm(t("Хранители «{team}» узнают о вызове сейчас, и у них пойдёт время ответа — столько же, сколько ушло у вас.", { team: b.defender.name }), { title: t("Начать испытание города {city}?", { city: b.bookName }), okLabel: t("Испытать") });
    if (!ok) return;
    try { await api(`/api/games/${gameId}/battles/${b.id}/attack`, { method: "POST" }); notify(t("Испытание начато")); onChanged(); }
    catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); }
  }

  async function cancel() {
    const ok = await confirm(t("Вызов будет отменён. Минимальная ставка на этот город для вашей команды вырастет на {n}.", { n: b.cancelPenalty ?? 5 }), { title: t("Отменить вызов городу {city}?", { city: b.bookName }), okLabel: t("Отменить вызов"), danger: true });
    if (!ok) return;
    try { await api(`/api/games/${gameId}/battles/${b.id}/cancel`, { method: "POST" }); notify(t("Вызов отменён")); onChanged(); }
    catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); }
  }

  async function askAlly(team: { id: string; name: string }) {
    const ok = await confirm(t("Команда «{team}» узнает, что мир нарушен, и сможет принять союз: её участники будут учить стихи ответа вместе с вами.", { team: team.name }), { title: t("Попросить «{team}» о защитном союзе?", { team: team.name }), okLabel: t("Попросить") });
    if (!ok) return;
    try { await api(`/api/games/${gameId}/battles/${b.id}/allies`, { method: "POST", body: JSON.stringify({ teamId: team.id }) }); notify(t("Просьба отправлена команде «{team}»", { team: team.name })); setAsking(false); onChanged(); }
    catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); }
  }
  async function decideAlly(accept: boolean) {
    if (!b.myAlliance) return;
    const ok = await confirm(accept ? t("Ваши участники смогут учить стихи ответа вместе с хранителями «{team}». Все команды узнают о союзе.", { team: b.defender.name }) : t("Хранители «{team}» узнают об отказе.", { team: b.defender.name }), { title: accept ? t("Встать на защиту города {city}?", { city: b.bookName }) : t("Отказать в союзе?"), okLabel: accept ? t("Принять союз") : t("Отказать"), danger: !accept });
    if (!ok) return;
    try { await api(`/api/games/${gameId}/battles/${b.id}/allies/${b.myAlliance.id}/${accept ? "accept" : "decline"}`, { method: "POST" }); notify(accept ? t("Вы в защитном союзе") : t("Отказано")); onChanged(); }
    catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); }
  }

  const attackTime = b.startedAt && b.attackDoneAt ? fmtLeft(Date.parse(b.attackDoneAt) - Date.parse(b.startedAt)) : "";
  const allies = b.allies ?? [];
  const candidates = b.allyCandidates ?? [];
  return (
    <div className={"battle " + b.status.toLowerCase()}>
      <div className="row between nowrap">
        <div className="grow"><div className="strong"><Icon name="wave" /> {t("Испытание · {city}", { city: b.bookName })}</div><div className="muted small">{attacker ? t("Вы — претенденты, против «{team}»", { team: b.defender.name }) : ally ? t("Вы — союзники хранителей «{team}», вызов от «{other}»", { team: b.defender.name, other: b.attacker.name }) : t("Вы — хранители, вызов от «{team}»", { team: b.attacker.name })}</div></div>
        <Chip tone={myTurn || launching ? "accent" : battleTone(b.status, attacker)}>{BATTLE_STATUS[b.status]}</Chip>
      </div>
      {(b.violation || (b.defenseFactor ?? 1) > 1) && (
        <div className="row mt-2">
          <Chip tone="bad" icon="alert">{t("мир нарушен")}</Chip>
          {(b.defenseFactor ?? 1) > 1 && <HelpPopup className="chip-hint" name={t("защита ×{k}", { k: b.defenseFactor ?? 2 })} trigger={<Chip tone="warn" icon="shield">{t("защита ×{k}", { k: b.defenseFactor ?? 2 })}</Chip>}><p>{t("Мир нарушен, а в игре две команды: каждый стих хранителей в ответе считается за два.")}</p></HelpPopup>}
          {allies.map((a) => <Chip key={a.id} tone={a.status === "ACTIVE" ? "ok" : "neutral"} icon={a.status === "ACTIVE" ? "shield" : "clock"} color={a.team.color}>{a.status === "ACTIVE" ? t("союзник: {team}", { team: a.team.name }) : t("ждём ответа: {team}", { team: a.team.name })}</Chip>)}
        </div>
      )}
      {/* Схема этапов и чей ход (решение владельца 31.10): срок, «на проверке» и счёт — в ней, а не россыпью текста. */}
      <TrialFlow b={b} teamId={teamId} now={now} />
      <p className="muted small mt-2">
        {t("Ставка: {n}", { n: verses(b.bid) })}
        {!attacker && (mul > 1 || need !== b.bid) && ` · ${mul > 1 ? t("хранителям нужно выучить {n}", { n: verses(needReal) }) : t("хранителям нужно {n}", { n: verses(need) })}`}
        {b.status === "DEFENSE" && ` · ${t("вызов: {n} за {time}", { n: verses(b.bid), time: attackTime })}`}
      </p>
      {error && <p className="error" role="alert">{error}</p>}
      {/* Атака после одобрения не начинается сама (решение владельца 01.11): капитан нажимает «Атаковать», когда команде удобно, кроме ночи и шторма. */}
      {launching && (
        <div className="mt-2 stack-sm">
          <div className="note"><Icon name="check" /><span>{t("Вызов одобрен. Хранители ещё не знают о нём: нажмите «Испытать», когда команда готова — у них будет столько же времени, сколько ушло у вас.")}</span></div>
          {isCaptain
            ? <div className="actions"><button type="button" disabled={!canSend} onClick={() => void launch()}><Icon name="flag" />{t("Испытать")}</button></div>
            : <p className="hint">{t("Испытание начинает капитан или заместитель.")}</p>}
          {night && <p className="hint">{t("Ночью испытание не начинают: с 7:00 по местному времени.")}</p>}
          {storm && !night && <p className="hint">{t("В шторм испытание не начинают.")}</p>}
        </div>
      )}
      {b.status === "QUEUED" && attacker && (
        <div className="field">
          <label htmlFor={"bid-" + b.id}>{t("Ставка, стихов")}</label>
          <div className="row nowrap">
            <input id={"bid-" + b.id} type="number" inputMode="numeric" value={bid} onChange={(e) => setBid(Number(e.target.value))} />
            <button type="button" className="secondary" onClick={() => void raise()}>{t("Изменить ставку")}</button>
          </div>
        </div>
      )}
      {b.violation && live && b.defender.id === teamId && candidates.length > 0 && (
        <div className="mt-2">
          {!asking
            ? <div className="actions">{canAlly ? <button type="button" className="secondary" onClick={() => setAsking(true)}><Icon name="shield" />{t("Попросить помощь")}</button> : <p className="hint">{t("Попросить другую команду о защитном союзе может капитан, заместитель или посол.")}</p>}</div>
            : (
              <div className="stack-sm">
                <p className="muted small">{t("Кого позвать на защиту? Участники союзника будут учить стихи ответа вместе с вами.")}</p>
                <div className="row">{candidates.map((c) => <button key={c.id} type="button" className="secondary" onClick={() => void askAlly(c)}><Icon name="shield" />{c.name}</button>)}<button type="button" className="ghost icon" aria-label={t("Отмена")} title={t("Отмена")} onClick={() => setAsking(false)}><Icon name="x" /></button></div>
              </div>
            )}
        </div>
      )}
      {ally && b.myAlliance?.status === "PROPOSED" && (
        <div className="mt-2">
          <div className="note warn"><Icon name="shield" /><span>{t("Команда «{team}» просит о защитном союзе: «{other}» нарушила мир вызовом её городу. Если принять, ваши участники будут учить стихи ответа вместе с хранителями.", { team: b.defender.name, other: b.attacker.name })}</span></div>
          {canAlly
            ? <div className="actions"><button type="button" onClick={() => void decideAlly(true)}><Icon name="shield" />{t("Принять союз")}</button><button type="button" className="ghost" onClick={() => void decideAlly(false)}>{t("Отказать")}</button></div>
            : <p className="hint">{t("Принять или отказать может капитан, заместитель или посол.")}</p>}
        </div>
      )}
      {allyActive && b.status !== "DEFENSE" && <p className="muted small mt-2">{b.status === "QUEUED" ? t("Вызов ещё в очереди. Когда дойдёт до ответа, вы будете учить стихи вместе с хранителями.") : t("Претенденты учат. Когда начнётся ответ, вы будете учить стихи вместе с хранителями.")}</p>}
      {!attacker && !ally && b.status === "ATTACK" && <p className="muted small mt-2">{t("Претенденты учат. После проверки их записей у вас будет столько же времени на ответ.")}</p>}
      {attacker && b.status === "DEFENSE" && <p className="muted small mt-2">{t("Хранители отвечают. Их счёт откроется в конце испытания.")}</p>}
      {(b.status === "ATTACK" || b.status === "DEFENSE") && (attacker || b.status === "DEFENSE") && (!ally || allyActive) && (
        <>
          <div className="progress mt-2"><span style={{ width: `${Math.min(100, need ? (sum / need) * 100 : 0)}%` }} /></div>
          <div className="muted small mt-1">{mul > 1 ? t("Выучено {l} · принято {c} · зачтено {a} из {b}", { l: learnedN, c: approvedN, a: sum, b: need }) : t("Выучено {a} из {b} · принято {c}", { a: sum, b: need, c: approved })}{!attacker && b.entries.some((e) => e.carried) ? ` · ${t(mul > 1 ? "перенесено ранее: {n}" : "зачтено ранее: {n}", { n: b.entries.filter((e) => e.carried).reduce((s, e) => s + e.verses, 0) })}` : ""}</div>
          {wall && sum < need && (
            <p className={"def-calc " + (wallGap === 0 ? "ok" : "warn")}>
              <Icon name="wall" />
              <span>
                {(mul > 1 ? t("Выучено {l} + стена {w} · зачтено {s} из {n}", { l: learnedN, w: wallUseReal, s: sum + wallUse, n: need }) : t("Выучено {a} + стена {w} = {s} из {n}", { a: sum, w: wallUse, s: sum + wallUse, n: need }))}{wall.verses > wallUseReal ? ` (${t("в стене {n}", { n: wall.verses })})` : ""} · {wallGap === 0 ? t("хватает") : t("не хватает ещё {n}", { n: verses(wallGapReal) })}
                <Help>{t("Стена ляжет в ответ сама за минуту до конца времени ответа: из блоков возьмутся только недостающие стихи, остальное останется в стене. Если выученного вместе со стеной хватает, ответ засчитается без нажатия. Записи на проверке считаются выученными.")}</Help>
              </span>
            </p>
          )}
          {/* Карта книги (решение владельца 02.11): своя сторона видит всю книгу и чьи стихи уже закрыты, прежде чем брать отрывок — хранители в ответе, претенденты в вызове. */}
          {!ally && ((attacker && b.status === "ATTACK" && !b.attackDoneAt) || (!attacker && b.status === "DEFENSE" && !b.defenseDoneAt)) && (
            <details className="disclose sm book-map-fold" open>
              <summary><Icon name="book" />{t("Книга")}<Icon name="chevron-down" className="chev" /></summary>
              <BookMap gameId={gameId} bookCode={b.bookCode} battleId={b.id} version={b.entries.length + (passage ? 1 : 0)} look={attacker ? "stones" : "bricks"} />
            </details>
          )}
          {!attacker && !passage && b.status === "DEFENSE" && !b.defenseDoneAt && (
            isCaptain && !ally ? <PassagePicker gameId={gameId} battleId={b.id} need={needReal} doubled={mul > 1} onChosen={onChanged} /> : <div className="note warn"><Icon name="clock" /><span>{t("Ждём: капитан выбирает отрывок ответа.")}</span></div>
          )}
          {passage && <VerseChecklist gameId={gameId} b={b} passage={passage} locked={!myTurn || night} onChanged={onChanged} members={members} meId={meId} canFor={canFor} />}
          {isCaptain && myTurn && !ally && sum < need && !wall && <p className="hint">{t("Не хватает {n}", { n: verses(Math.ceil((need - sum) / mul)) })}</p>}
          {/* Времена суток (решение владельца 03.10) и шторм (24.10): ночью и в шторм стихи не отправляют. Утреннего окна для вызова нет (01.11). */}
          {myTurn && night && <NightNote tone="warn">{t("Ночь: испытание ждёт утра. С 7:00 по местному времени можно отмечать стихи и отправлять на проверку.")}</NightNote>}
          {myTurn && storm && !night && <div className="note warn"><Icon name="clock" /><span>{t("Шторм: отправить на проверку можно, когда буря пройдёт.")}</span></div>}
          <div className="actions">
            {isCaptain && myTurn && !ally && <button type="button" disabled={sum < need || !canSend} onClick={() => void submit()}><Icon name="send" />{attacker ? t("Отправить вызов на проверку") : t("Отправить ответ на проверку")}</button>}
          </div>
        </>
      )}
      {/* Отмена вызова капитаном на любом шаге нападения (решение владельца 01.11); с 03.11 со штрафом: минимальная ставка на этот город растёт на 5 стихов. */}
      {attacker && isCaptain && (b.status === "QUEUED" || b.status === "ATTACK") && (
        <div className="actions mt-2"><button type="button" className="ghost icon" aria-label={t("Отменить вызов")} title={t("Отменить вызов")} onClick={() => void cancel()}><Icon name="x" /></button></div>
      )}
    </div>
  );
}


/** Отрывок с отметками: участник отмечает выученные стихи и прикрепляет ссылку на видео. */
function VerseChecklist({ gameId, b, passage, locked, onChanged, members = [], meId = "", canFor = false }: { gameId: string; b: BattleDto; passage: PassageDto; locked: boolean; onChanged: () => void; /** Отметка за участника (решение владельца 07.11): капитан, заместитель или летописец отмечают стихи и прикрепляют видео за того, кто не может зайти сам. */ members?: ForMember[]; meId?: string; canFor?: boolean }) {
  const { notify } = useUi();
  /** За кого отмечаются стихи: пусто — за себя. */
  const [forId, setForId] = useState("");
  /** Стихи выбранного участника в этом испытании и сданные им раньше — с сервера, чтобы список показывал их как свои. */
  const [other, setOther] = useState<{ mine: number[]; learned: number[] } | null>(null);
  const forName = members.find((x) => x.userId === forId)?.name ?? "";
  const loadOther = useCallback(async (uid: string) => {
    try { setOther(await api<{ mine: number[]; learned: number[] }>(`/api/games/${gameId}/battles/${b.id}/verses-of/${encodeURIComponent(uid)}`)); }
    catch { setOther({ mine: [], learned: [] }); }
  }, [gameId, b.id]);
  useEffect(() => { if (forId) void loadOther(forId); else setOther(null); }, [forId, loadOther, b.entries.length]);
  const loading = Boolean(forId) && other === null;
  const mine = useMemo(() => new Set(forId ? other?.mine ?? [] : b.myVerses), [forId, other, b.myVerses]);
  // Стих сдаётся один раз (решение владельца 03.10): принятые в прошлых испытаниях этой книги отмечать нельзя.
  const learned = useMemo(() => forId ? new Set(other?.learned ?? []) : new Set((b.learnedVerses ?? []).filter((i) => !b.myVerses.includes(i))), [forId, other, b.learnedVerses, b.myVerses]);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [links, setLinks] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = (idx: number) => { if (locked || loading || mine.has(idx) || learned.has(idx)) return; setSel((s) => { const n = new Set(s); if (n.has(idx)) n.delete(idx); else n.add(idx); return n; }); };
  /** В вызове участник сдаёт не меньше двух стихов подряд (решение владельца 06.11): среди своих и отмеченных должны быть два соседних. */
  const hasRun = b.mySide !== "ATTACK" || [...mine, ...sel].some((v) => (mine.has(v + 1) || sel.has(v + 1)));
  async function send() {
    setBusy(true); setError(null);
    try {
      const r = await api<{ added: number; sum: number; learned?: number }>(`/api/games/${gameId}/battles/${b.id}/entries`, { method: "POST", body: JSON.stringify({ verses: [...sel], links, ...(forId ? { forUserId: forId } : {}) }) });
      // У хранителей при защите ×2 sum — зачтённое (29.11): показываем и настоящее число, и зачтённое.
      const doubled = r.learned !== undefined && r.learned !== r.sum;
      notify(forId ? (doubled ? t("Засчитано {a} за участника {name}. Команда выучила {l}, зачтено {s}", { a: verses(r.added), name: forName, l: r.learned ?? r.sum, s: r.sum }) : t("Засчитано {a} за участника {name}. Команда выучила {s}", { a: verses(r.added), name: forName, s: r.sum })) : (doubled ? t("Засчитано {a}. Команда выучила {l}, зачтено {s}", { a: verses(r.added), l: r.learned ?? r.sum, s: r.sum }) : t("Засчитано {a}. Команда выучила {s}", { a: verses(r.added), s: r.sum }))); setSel(new Set()); setLinks([]); onChanged(); if (forId) void loadOther(forId);
    } catch (e) { setError(e instanceof ApiError ? (e.issues?.map((i) => i.message).join("; ") || e.message) : t("Ошибка сети")); }
    finally { setBusy(false); }
  }
  const entries = b.entries.filter((e) => e.side === (b.mySide ?? "ATTACK"));
  return (
    <div className="passage mt-3">
      <div className="row between"><span className="strong">{t("Отрывок {ref}", { ref: passage.ref })}{!locked && <Help>{t("Отметьте выученные стихи, вставьте ссылку на видео и нажмите «Засчитать». Можно частями.")}{b.mySide === "ATTACK" ? ` ${t("В вызове каждый сдаёт не меньше двух стихов подряд.")}` : ""}</Help>}</span><span className="muted small">{forId ? t("участник выучил {a} из {b}", { a: mine.size, b: passage.end - passage.start + 1 }) : t("вы выучили {a} из {b}", { a: mine.size, b: passage.end - passage.start + 1 })}</span></div>
      {/* Отметка за участника (решение владельца 07.11): капитан, заместитель или летописец выбирают, за кого отмечают. */}
      {!locked && canFor && members.some((x) => x.userId !== meId) && (
        <div className="field">
          <label htmlFor={`for-${b.id}`}>{t("Отметить за")}</label>
          <Picker id={`for-${b.id}`} value={forId} onChange={(v) => { setForId(v); setSel(new Set()); setError(null); }} placeholder={t("себя")} options={members.filter((x) => x.userId !== meId).map((x) => ({ value: x.userId, label: x.name }))} />
        </div>
      )}
      <ul className="verses">
        {(passage.verses ?? []).map((v) => {
          const done = mine.has(v.idx), on = sel.has(v.idx), was = learned.has(v.idx);
          return (
            <li key={v.idx} className={done ? "done" : was ? "was" : on ? "on" : ""}>
              <button type="button" role="checkbox" aria-checked={done || on} disabled={locked || loading || done || was} onClick={() => toggle(v.idx)} title={was ? (forId ? t("Участник уже сдавал этот стих раньше") : t("Вы уже сдавали этот стих раньше")) : undefined}>
                <span className="box">{(done || on) && <Icon name="check" />}</span>
                <span className="ref">{v.ref}{was && <span className="muted small"> · {t("сдано раньше")}</span>}</span>
                <span className="text">{v.text ?? ""}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {!locked && (
        <div className="entry-form">
          {/* Ссылки — кнопкой «Вставить ссылку», как в сдаче дела (решение владельца 06.11). */}
          <LinksField label={t("Ссылки на видео")} links={links} onChange={setLinks} />
          {sel.size > 0 && !hasRun && <p className="hint">{t("В вызове участник сдаёт не меньше двух стихов подряд: отметьте и соседний стих.")}</p>}
          {error && <p className="error" role="alert">{error}</p>}
          <div className="actions"><button type="button" disabled={busy || loading || sel.size === 0 || !hasRun || links.length === 0} onClick={() => void send()}><Icon name="check" />{sel.size ? t("Засчитать {n}", { n: verses(sel.size) }) : t("Засчитать")}</button></div>
        </div>
      )}
      {entries.length > 0 && (
        <ul className="list mt-2">
          {entries.map((e) => (
            <li key={e.id}>
              <div className="main">
                <span className="title">{e.ref} <span className="muted small">· {verses(e.verses)} · {e.nickname}</span>{(e.weight ?? 1) > 1 && <Chip tone="accent" icon="sword">{t("воин ×{k}", { k: e.weight ?? 1 })}</Chip>}</span>
                {e.adminComment && <span className="meta">{t("Комментарий: {c}", { c: e.adminComment })}</span>}
                {e.links.length > 0 && <span className="meta">{e.links.map((l, i) => <a key={l} className="vlink" href={l} target="_blank" rel="noopener noreferrer" aria-label={e.links.length > 1 ? `${t("Видео")} ${i + 1}` : t("Видео")} title={e.links.length > 1 ? `${t("Видео")} ${i + 1}` : t("Видео")}><Icon name="video" />{e.links.length > 1 ? i + 1 : ""}</a>)}</span>}
              </div>
              <Chip tone={e.status === "APPROVED" ? "ok" : e.status === "REJECTED" ? "bad" : "warn"} icon={e.status === "APPROVED" ? "check" : e.status === "REJECTED" ? "alert" : "clock"}>{e.status === "APPROVED" ? t("принято") : e.status === "REJECTED" ? t("возвращено") : t("на проверке")}</Chip>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Капитан хранителей выбирает последовательный отрывок из всей книги: нажатие на первый и последний стих. */
function PassagePicker({ gameId, battleId, need, doubled = false, onChosen }: { gameId: string; battleId: string; need: number; /** Защита ×2: need — настоящие стихи, каждый считается за два (29.11). */ doubled?: boolean; onChosen: () => void }) {
  const { notify } = useUi();
  // Текст книги не меняется: однажды полученный лежит в памяти до закрытия вкладки и второй раз не запрашивается (ревизия скорости, этап 2).
  const bookUrl = `/api/games/${gameId}/battles/${battleId}/book`;
  const [book, setBook] = useState<BookTextDto | null>(() => ready<BookTextDto>(bookUrl));
  const [chapter, setChapter] = useState(0);
  const [a, setA] = useState<{ c: number; v: number } | null>(null);
  const [z, setZ] = useState<{ c: number; v: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { const have = ready<BookTextDto>(bookUrl); if (have) { setBook(have); return; } apiReady<BookTextDto>(bookUrl, { join: true }).then(setBook).catch((e) => setError(e instanceof ApiError ? e.message : t("Ошибка сети"))); }, [bookUrl]);
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!book) return <p className="muted small mt-2">{t("Загружаем книгу…")}</p>;
  const lin = (c: number, v: number) => book.verseCounts.slice(0, c).reduce((s, n) => s + n, 0) + v;
  const inRange = (c: number, v: number) => a && z && lin(c, v) >= lin(a.c, a.v) && lin(c, v) <= lin(z.c, z.v);
  const click = (c: number, v: number) => {
    if (!a || (a && z)) { setA({ c, v }); setZ(null); return; }
    if (lin(c, v) < lin(a.c, a.v)) { setZ(a); setA({ c, v }); } else setZ({ c, v });
  };
  const count = a && z ? lin(z.c, z.v) - lin(a.c, a.v) + 1 : 0;
  async function confirmPassage() {
    if (!a || !z) return;
    try { await api(`/api/games/${gameId}/battles/${battleId}/defense-passage`, { method: "POST", body: JSON.stringify({ from: `${a.c + 1}:${a.v + 1}`, to: `${z.c + 1}:${z.v + 1}` }) }); notify(t("Отрывок ответа утверждён")); onChosen(); }
    catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); }
  }
  const status = a ? (z ? `${a.c + 1}:${a.v + 1} — ${z.c + 1}:${z.v + 1} · ${verses(count)}` : t("начало {ref}, выберите конец", { ref: `${a.c + 1}:${a.v + 1}` })) : t("ничего не выбрано");
  return (
    <div className="passage-picker mt-3">
      <p className="hint">{doubled ? t("Нажмите первый и последний стих — не меньше {n}: каждый стих хранителей считается за два.", { n: verses(need) }) : t("Нажмите первый и последний стих — не меньше {n}.", { n: verses(need) })}</p>
      <div className="field">
        <label htmlFor={"chapter-" + battleId}>{t("Глава")}</label>
        <Picker id={"chapter-" + battleId} className="chapter-select" value={String(chapter)} onChange={(v) => setChapter(Number(v))} options={book.verseCounts.map((n, c) => ({ value: String(c), label: String(c + 1), hint: t("{n} ст.", { n }) }))} />
      </div>
      <ul className="verses">
        {(book.chapters?.[chapter] ?? []).map((text, v) => {
          const on = inRange(chapter, v) || (a && a.c === chapter && a.v === v);
          return (
            <li key={v} className={on ? "on" : ""}>
              <button type="button" aria-pressed={Boolean(on)} onClick={() => click(chapter, v)}><span className="ref">{chapter + 1}:{v + 1}</span><span className="text">{text}</span></button>
            </li>
          );
        })}
      </ul>
      <p className="hint" aria-live="polite">{status}</p>
      <div className="actions"><button type="button" disabled={!a || !z} onClick={() => void confirmPassage()}><Icon name="check" />{t("Утвердить отрывок")}</button></div>
    </div>
  );
}
