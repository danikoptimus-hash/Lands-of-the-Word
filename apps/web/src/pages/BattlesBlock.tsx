import { useCallback, useState } from "react";
import { BOOKS } from "@lotw/domain";
import { api, ApiError, apiReady, ready, type BattleDto, type PassageDto, type BattleEntryDto } from "../lib/api";
import { useUi } from "../lib/ui";
import { t } from "../lib/i18n";
import { fmtDate, plural } from "../lib/format";
import { Icon } from "../components/Icon";
import { Help } from "../components/Help";
import { Chip } from "../components/Chip";
import { TeamAvatar } from "../components/TeamAvatar";
import { Tabs } from "../components/Tabs";
import { Sheet } from "../components/Sheet";
import { EmptyState } from "../components/State";
import { LinkList, ReturnBox, ReviewCard, useAutoRefresh, useLocalFix } from "./SubmissionsBlock";
import { TrialFlow, type StepKey } from "./TrialFlow";
import { ClockFace } from "../components/TrialClock";

const BOOK_BY_CODE = new Map(BOOKS.map((b) => [b.code, b]));
const verses = (n: number) => plural(n, ["стих", "стиха", "стихов"]);
const bookName = (code: string) => BOOK_BY_CODE.get(code)?.nameRu ?? code;

/** Стрелка «претенденты → хранители» со знаком испытания над ней (решение владельца 01.11). */
function TrialArrow() {
  // По эскизу владельца 01.11: знак испытания (две волны), к концу которых прикреплён наконечник стрелки; без древка.
  return (
    <svg className="trial-arrow" viewBox="0 0 30 24" width="30" height="20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 9c2-3 4-3 6 0s4 3 6 0 4-3 6 0M2 15c2-3 4-3 6 0s4 3 6 0 4-3 6 0" />
      <path d="M22.5 7.5 27.5 12l-5 4.5" />
    </svg>
  );
}

/**
 * Испытания за города и проверка записей обеих сторон (переделка по решению владельца 01.11): в карточке — город,
 * аватарки сторон со стрелкой и шкала этапов. Медальоны шкалы нажимаются: «Стихи» и «Ответ» открывают отрывок
 * с раскладкой, «Проверка» — записи стороны с «Принять»/«Вернуть»; счётчик на медальоне — записи на проверке.
 * Счётчик карточки — все записи на проверке. В листе отрывка сверху — часы стороны (решение владельца 03.11).
 */
export function BattlesBlock({ gameId, version = 0, onDecided }: { gameId: string; version?: number; onDecided: (left?: number) => void }) {
  const { notify, confirm } = useUi();
  const [rows, setRows] = useState<BattleDto[] | null>(() => ready<{ battles: BattleDto[] }>(`/api/games/${gameId}/battles`)?.battles ?? null);
  const [loadError, setLoadError] = useState(false);
  const [filter, setFilter] = useState<"active" | "done">("active");
  const [returning, setReturning] = useState<string | null>(null);
  /** «Время вышло» (решение владельца 05.11): открыт ящик комментария для этого испытания. */
  const [expiring, setExpiring] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null); // гаснут кнопки только у решаемой записи (04.10)
  const [sheet, setSheet] = useState<{ battleId: string; step: StepKey } | null>(null);
  const listUrl = `/api/games/${gameId}/battles`;
  const fix = useLocalFix<BattleDto>(setRows);
  const load = useCallback(() => { const since = fix.mark(); return apiReady<{ battles: BattleDto[] }>(listUrl, { share: true }).then((r) => { setRows(fix.apply(r.battles, since)); setLoadError(false); }).catch(() => setLoadError(true)); }, [listUrl, fix]);
  useAutoRefresh(load, version, gameId);

  async function decide(battleId: string, entryId: string, approve: boolean, comment = "") {
    setBusyId(entryId);
    try {
      await api(`/api/games/${gameId}/battles/${battleId}/entries/${entryId}/decide`, { method: "POST", body: JSON.stringify({ approve, comment }) });
      // Запись сразу меняет отметку; суммы и часы стороны приходят со свежим списком следом (onDecided).
      fix.add((rs) => rs.map((b) => (b.id !== battleId ? b : { ...b, entries: b.entries.map((e) => (e.id === entryId && e.status === "SUBMITTED" ? { ...e, status: approve ? "APPROVED" : "REJECTED", adminComment: approve ? e.adminComment : comment } : e)) })), listUrl, "battles");
      notify(approve ? t("Запись принята") : t("Запись возвращена")); setReturning(null); onDecided();
    }
    catch (e) { notify(e instanceof ApiError ? e.message : t("Ошибка сети"), "bad"); }
    finally { setBusyId(null); }
  }
  /** Закрыть ход стороны как просроченный: претендентам — сгоревший вызов, хранителям — потерянный город. */
  async function expire(b: BattleDto, comment: string) {
    const attack = b.status === "ATTACK";
    const ok = await confirm(attack ? t("Ход претендентов закроется как просроченный: вызов сгорит, к ставке команды добавится штраф. Отменить нельзя.") : t("Ход хранителей закроется как просроченный: город будет потерян, если стена не закроет ответ. Отменить нельзя."), { title: t("Время вышло?"), okLabel: t("Время вышло") });
    if (!ok) return;
    setBusyId(b.id);
    try { await api(`/api/games/${gameId}/battles/${b.id}/expire`, { method: "POST", body: JSON.stringify({ comment }) }); notify(t("Ход закрыт как просроченный")); setExpiring(null); setSheet(null); onDecided(); }
    catch (e) { notify(e instanceof ApiError ? e.message : t("Ошибка сети"), "bad"); }
    finally { setBusyId(null); }
  }
  const all = rows ?? [];
  const active = all.filter((b) => b.status === "ATTACK" || b.status === "DEFENSE" || b.status === "QUEUED");
  // В кружке — число идущих испытаний, как на вкладке «Идут» (решение владельца 04.11: «почему на плитке цифра 1, если
  // активных испытаний 3?!»); раньше считались записи на проверке.
  const pending = active.length;
  // Вторая вкладка — только завершённые, без идущих (решение владельца 03.11: «„все“ меня запутывает»).
  const done = all.filter((b) => !active.includes(b));
  const shown = filter === "done" ? done : active;
  const open = sheet ? all.find((b) => b.id === sheet.battleId) ?? null : null;
  const sheetSide = sheet?.step === "check2" || sheet?.step === "answer" ? "DEFENSE" : "ATTACK";

  return (
    <ReviewCard icon="wave" title={t("Испытания")} count={pending} loading={!rows} error={loadError} onRetry={() => void load()}>
      {all.length > 0 && (
        <>
          {all.length > active.length && <Tabs value={filter} onChange={setFilter} ariaLabel={t("Какие испытания показывать")} items={[{ key: "active", label: t("Идут"), count: active.length }, { key: "done", label: t("Завершённые"), count: done.length }]} />}
          {shown.length === 0 ? <EmptyState inline icon="wave" text={t("Сейчас испытаний нет.")} /> : shown.map((b) => {
            const pendingA = b.entries.filter((e) => e.side === "ATTACK" && e.status === "SUBMITTED").length;
            const pendingD = b.entries.filter((e) => e.side === "DEFENSE" && e.status === "SUBMITTED").length;
            return (
              <div key={b.id} className="trial">
                <div className="trial-head">
                  <span className="city"><Icon name="city" />{bookName(b.bookCode)}</span>
                  <TeamAvatar name={b.attacker.name} color={b.attacker.color} avatarId={b.attacker.avatarId} size="sm" title={b.attacker.name} teamId={b.attacker.id} />
                  <TrialArrow />
                  <TeamAvatar name={b.defender.name} color={b.defender.color} avatarId={b.defender.avatarId} size="sm" title={b.defender.name} teamId={b.defender.id} />
                </div>
                <TrialFlow b={b} teamId={null} turn={false} admin
                  onStep={(step) => setSheet({ battleId: b.id, step })}
                  canOpen={{ learn: Boolean(b.passage), answer: Boolean(b.defensePassage), check1: b.entries.some((e) => e.side === "ATTACK"), check2: b.entries.some((e) => e.side === "DEFENSE") }}
                  badges={{ check1: pendingA, check2: pendingD }} />
              </div>
            );
          })}
        </>
      )}
      {open && sheet && (sheet.step === "learn" || sheet.step === "answer") && (
        <Sheet size="md" onClose={() => setSheet(null)} title={`${sheet.step === "learn" ? t("Вызов") : t("Ответ")} · ${bookName(open.bookCode)} ${(sheet.step === "learn" ? open.passage : open.defensePassage)?.ref ?? ""}`}>
          {sheet.step === "learn" && open.attackClock && <ClockFace clock={open.attackClock} kind="attack" />}
          {sheet.step === "answer" && open.defenseClock && <ClockFace clock={open.defenseClock} kind="defense" />}
          <PassageBody passage={sheet.step === "learn" ? open.passage : open.defensePassage} entries={open.entries.filter((e) => e.side === sheetSide)} />
        </Sheet>
      )}
      {open && sheet && (sheet.step === "check1" || sheet.step === "check2") && (
        <Sheet size="md" onClose={() => setSheet(null)} title={`${t("Проверка")} · ${sheetSide === "ATTACK" ? t("вызов") : t("ответ")} · ${bookName(open.bookCode)}`}>
          {/* Ход стороны идёт: «Время вышло» закрывает его как просроченный (решение владельца 05.11), с комментарием команде. */}
          {open.status === sheetSide && (
            <div className="expire-row">
              <div className="row nowrap">
                <span className="small muted">{t("Нерабочая ссылка или подменённое сообщение?")}</span>
                <Help popup>{t("Пока запись лежит на проверке, часы стороны стоят, и команда может выигрывать время на заучивание: сдать ссылку, которая не открывается («вы не состоите в чате»), или подменить сообщение в Телеграме после сдачи. Признаки: ссылка не открывается; сообщение помечено «изменено» или отправлено позже времени сдачи, показанного у записи. Такую запись можно вернуть, а при явном обмане нажать «Время вышло»: ход стороны закрывается как просроченный. Претендентам это сгоревший вызов со штрафом к ставке, хранителям — потерянный город (стена, если есть, ложится в ответ). Комментарий увидит команда.")}</Help>
                {expiring !== open.id && <button type="button" className="secondary danger sm" onClick={() => setExpiring(open.id)} disabled={busyId === open.id}><Icon name="clock" />{t("Время вышло")}</button>}
              </div>
              {expiring === open.id && <ReturnBox placeholder={t("Комментарий команде: почему ход закрыт")} okLabel={t("Время вышло")} busy={busyId === open.id} onOk={(text) => void expire(open, text)} onCancel={() => setExpiring(null)} />}
            </div>
          )}
          <ul className="list">
            {open.entries.filter((e) => e.side === sheetSide).map((e) => (
              <li key={e.id} className="review-item">
                <div className="main">
                  <span className="title">{e.ref}</span>
                  <span className="meta"><span>{verses(e.verses)}</span><span>· {e.nickname}</span><span>· {fmtDate(e.createdAt)}</span></span>
                  {e.note && <span className="report">{e.note}</span>}
                </div>
                <div className="side">
                  <LinkList links={e.links} kind="video" />
                  {e.status === "SUBMITTED" ? (
                    <>
                      {returning !== e.id && <button type="button" className="secondary sm icon" aria-label={t("Вернуть")} title={t("Вернуть")} onClick={() => setReturning(e.id)} disabled={busyId === e.id}><Icon name="x" /></button>}
                      <button type="button" className="sm" onClick={() => void decide(open.id, e.id, true)} disabled={busyId === e.id}><Icon name="check" />{t("Принять")}</button>
                    </>
                  ) : <Chip tone={e.status === "APPROVED" ? "ok" : "bad"}>{e.status === "APPROVED" ? t("принято") : t("возвращено")}</Chip>}
                </div>
                {returning === e.id && <ReturnBox placeholder={t("Причина возврата: команда её увидит")} okLabel={t("Вернуть")} busy={busyId === e.id} onOk={(text) => void decide(open.id, e.id, false, text)} onCancel={() => setReturning(null)} />}
              </li>
            ))}
          </ul>
        </Sheet>
      )}
    </ReviewCard>
  );
}

/** Непрерывные отрезки стихов → подписи «8:25–8:30» по ссылкам стихов отрывка. */
function rangesOf(idxs: number[], refOf: (i: number) => string): string[] {
  const sorted = [...new Set(idxs)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++;
    out.push(i === j ? refOf(sorted[i]!) : `${refOf(sorted[i]!)}–${refOf(sorted[j]!)}`);
    i = j;
  }
  return out;
}

/**
 * Отрывок для администратора (решение владельца 04.10): текст выданного отрывка целиком и раскладка — кому какие стихи
 * достались, сколько у каждого принято, какие стихи ещё никто не отметил. Открывается с медальона «Стихи» или «Ответ»
 * на шкале испытания (решение владельца 01.11).
 */
function PassageBody({ passage, entries }: { passage: PassageDto | null; entries: BattleEntryDto[] }) {
  if (!passage) return null;
  const refOf = (i: number) => passage.verses?.find((v) => v.idx === i)?.ref ?? String(i);
  const byUser = new Map<string, { verses: Set<number>; approved: Set<number>; weight: number }>();
  const covered = new Set<number>();
  for (const e of entries) {
    const u = byUser.get(e.nickname) ?? { verses: new Set<number>(), approved: new Set<number>(), weight: e.weight ?? 1 };
    for (let i = e.start; i <= e.end; i++) { u.verses.add(i); covered.add(i); if (e.status === "APPROVED") u.approved.add(i); }
    byUser.set(e.nickname, u);
  }
  const free: number[] = [];
  for (let i = passage.start; i <= passage.end; i++) if (!covered.has(i)) free.push(i);
  const total = passage.end - passage.start + 1;
  return (
    <div className="passage-body">
      <p className="muted small">{t("Отрывок")} · {verses(total)}</p>
      <ul className="list compact">
        {[...byUser.entries()].map(([nick, u]) => (
          <li key={nick}><div className="main"><span className="title">{nick}{u.weight > 1 && <Chip tone="info" icon="sword">×{u.weight}</Chip>}</span><span className="meta"><span>{rangesOf([...u.verses], refOf).join(", ")}</span><span>· {verses(u.verses.size)}</span><span>· {t("принято {n}", { n: u.approved.size })}</span></span></div></li>
        ))}
        {byUser.size === 0 && <li><div className="main"><span className="muted small">{t("Стихи ещё никто не отметил.")}</span></div></li>}
        {free.length > 0 && byUser.size > 0 && <li><div className="main"><span className="title muted">{t("Никем не отмечены")}</span><span className="meta"><span>{rangesOf(free, refOf).join(", ")}</span><span>· {verses(free.length)}</span></span></div></li>}
      </ul>
      {passage.verses ? (
        <ol className="passage-text">
          {passage.verses.map((v) => <li key={v.idx} className={covered.has(v.idx) ? "covered" : undefined}><b>{v.ref}</b> {v.text ?? ""}</li>)}
        </ol>
      ) : <p className="hint">{t("Текст отрывка недоступен.")}</p>}
    </div>
  );
}
