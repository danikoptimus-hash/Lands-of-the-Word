import { MEASURE } from "../lib/measure";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BOOKS, cityTasksOpen, dayLight } from "@lotw/domain";
import { api, ApiError, apiReady, ready, setReady, type CityTaskDto, type MapCityDto, type MyCityDto, type SupportItemDto, type TaskLockDto, type VisitDto } from "../lib/api";
import { useUi } from "../lib/ui";
import { IMG } from "./MapLayers";
import { BurntScroll, CipherSeal, Crossword, LockChoice, LockRings, PickCooling, ProphetCandle, WaxEnvelope, findGap, ChiasmBoard } from "./CityForms";
import { WarSection, type ForMember } from "./BattlePanel";
import { WallSection } from "./Wall";
import { CityPassages, PassageSection, type PassagesDto } from "./Diplomacy";
import { t } from "../lib/i18n";
import { fmtDate, fmtPause, plural } from "../lib/format";
import { SpiralCity, cityStyleFromQuery } from "./SpiralCity";
import { Icon } from "../components/Icon";
import { AutoGrow } from "../components/AutoGrow";
import { NightNote } from "../components/NightNote";
import { Chip } from "../components/Chip";
import { Sheet } from "../components/Sheet";
import { Help, HelpPopup } from "../components/Help";
import { SquareAction } from "../components/SquareAction";
import { LoadingState } from "../components/State";
import { kindLabel } from "./RecipientsBlock";
import { PeoplePicker } from "../components/PeoplePicker";
import { LinksField } from "../components/LinksField";

const BOOK_BY_CODE = new Map(BOOKS.map((b) => [b.code, b]));
/** Пересказы районов (в списке и на кольцах замка) — личное удобство читателя, запоминается в браузере. */

/**
 * Попап города у команды: шапка (иллюстрация, книга, статус, «Столица», свеча пророка), индикатор шагов
 * 1 Порядок · 2 Районы · 3 Конверт, тело текущего шага, ниже свёрнутые секции «Проход» и «Испытание».
 * Шаги оформлены как замок с кольцами (и для порядка, и для выбора ответа), районы с печатью шифра и конверт с сургучом (решения 18.09).
 */
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Что о городе известно из карты ещё до ответа сервера: по этому шапка рисуется сразу (ревизия скорости, этап 2). */
export interface CityPreview { bookCode: string | null; cityType: string | null; city: Pick<MapCityDto, "owner" | "captured" | "isCapital" | "ruined"> | null }

/** Разница часов сервера и устройства (мс) по последнему ответу любого города: по ней идут паузы, пока свежий ответ в пути. */
let serverSkew = 0;
/**
 * Запомненный ответ города показывается сразу, свежий его подменяет. Но только если с тех пор не сменились ночь и «задания
 * открыты»: ночью сервер не отдаёт задания, знаки шифра и адресата, и дневной ответ показал бы их на мгновение.
 */
function stillFits(c: MyCityDto | null): MyCityDto | null {
  if (!c?.daytime?.timeZone) return c;
  const at = new Date(Date.now() + serverSkew);
  const night = dayLight(c.daytime.timeZone, at).phase === "night", open = cityTasksOpen(c.daytime.timeZone, at);
  const wasNight = c.daytime.phase === "night";
  return night === wasNight && open === (c.daytime.tasksOpen ?? !wasNight) ? c : null;
}
/** Начальная расстановка районов: черновик команды, если он содержит ровно эти районы; иначе порядок, в котором пришли районы.
 *  Круглый город (06.11): черновик — участки с «-» на пустых местах; кольца замка — полная перестановка. */
function orderDraftOf(c: MyCityDto): string[] | null {
  if (!c.content || c.state.orderSolved) return null;
  const ids = c.content.districts.map((d) => d.id);
  return c.content.plan === "spiral" ? spiralDraft(c.state.orderDraft, ids) : validDraft(c.state.orderDraft, ids);
}

/**
 * Свёрнутый раздел листа города. Содержимое создаётся при первом раскрытии — вместе с его запросом к серверу: раньше
 * «Стена», «Проход» и «Испытание» запрашивали данные сразу, хотя раздел могли и не открыть (ревизия скорости, этап 2).
 * Раскрытый однажды раздел живёт, пока открыт лист: повторное сворачивание ничего не сбрасывает.
 */
function Fold({ icon, title, children }: { icon: string; title: string; children: ReactNode }) {
  const [seen, setSeen] = useState(false);
  return (
    <details className="disclose" onToggle={(e) => { if (e.currentTarget.open) setSeen(true); }}>
      <summary><Icon name={icon} />{title}<Icon name="chevron-down" className="chev" /></summary>
      {seen && children}
    </details>
  );
}
/**
 * Счётчик выходов (решение владельца 02.10): пока задание открыто, сворачивание приложения и возврат в него сообщаются
 * серверу (сколько отсутствовал); при открытии задания — одно событие «открыл». Ничего не блокирует, только считает.
 */
function useAwayCounter(url: string | null) {
  useEffect(() => {
    if (!url || !MEASURE) return;
    void api(url, { method: "POST", body: JSON.stringify({ kind: "open" }) }).catch(() => {});
    let hiddenAt: number | null = null;
    const onVis = () => {
      if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
      if (hiddenAt == null) return;
      const awayMs = Date.now() - hiddenAt; hiddenAt = null;
      void api(url, { method: "POST", body: JSON.stringify({ kind: "away", awayMs }) }).catch(() => {});
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [url]);
}

export function CityPopup({ gameId, nodeKey, teamId, isCaptain, canAlly, version, container, onClose, onChanged, onTrade, members, meId, canFor, preview, passages, readOnly = false }: { /** Завершённая игра (решение владельца 03.12): только шапка города из данных карты — название и чей он; заданий, стены, испытаний и кнопок действий нет, на сервер ничего не запрашивается. */ readOnly?: boolean; /** Название книги, вид города и владелец из данных карты: шапка видна сразу, до ответа сервера. */ preview?: CityPreview | null; /** Запросы прохода команды — их уже держит страница команды. */ passages?: PassagesDto | null; /** Отметка стихов испытания за участника (решение владельца 07.11): состав команды, кто я, можно ли. */ members?: ForMember[]; meId?: string; canFor?: boolean; /** Послу: выставить этот свой город на обмен (решение владельца 04.11: обмен — из карточки города). */ onTrade?: () => void; gameId: string; nodeKey: string; teamId: string; isCaptain: boolean; /** Капитан, заместитель или посол: защитный союз. */ canAlly?: boolean; version: number; container?: HTMLElement | null; onClose: () => void; onChanged: () => void }) {
  const { notify, confirm } = useUi();

  const confirmMove = () => confirm(t("Это единственный перенос за игру."), { title: t("Перенести столицу в этот город?"), okLabel: t("Перенести") });
  const url = `/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}`;
  // Повторное открытие города — сразу с прежним ответом; свежий подменит его через мгновение.
  const [city, setCity] = useState<MyCityDto | null>(() => (readOnly ? null : stillFits(ready<MyCityDto>(url))));
  /** На экране прежний ответ, свежий ещё в пути; `touched` — игрок уже двигал районы (тогда его расстановку не трогаем). */
  const stale = useRef(city !== null), touched = useRef(false);
  // Экран расстановки районов тоже считается заданием для счётчика выходов.
  useAwayCounter(city?.content && !city.state.orderSolved ? `/api/games/${gameId}/my-city/${nodeKey}/tasks/order/focus` : null);
  const [error, setError] = useState<string | null>(null);
  const [order, setOrder] = useState<string[] | null>(() => (city ? orderDraftOf(city) : null));
  const [orderResult, setOrderResult] = useState<number | null>(null);
  const [taskIndex, setTaskIndex] = useState<number | null>(null);
  useEffect(() => { setRevealOnce(null); }, [taskIndex]);
  /** Письмо пророка: показывается один раз сразу после открытия подсказки (решение владельца 22.09), после закрытия исчезает. */
  const [letter, setLetter] = useState<{ verses: string; text: string[]; /** Хиазм: вместо текста района — одна зеркальная пара строк (решение владельца 05.11). */ pair: ChiasmPairDto | null } | null>(null);
  /** «К районам» возвращает к тому району, из которого ушли (решение владельца 22.09): запоминаем индекс и после
   *  возврата подводим список к его карточке. */
  const lastTask = useRef<number | null>(null);
  useEffect(() => {
    if (taskIndex !== null) { lastTask.current = taskIndex; return; }
    const i = lastTask.current; if (i === null) return;
    const el = document.querySelector<HTMLElement>(`[data-task-index="${i}"]`);
    // Крутим только тело шторки: scrollIntoView прокручивал и саму шторку (у неё overflow: hidden), шапка города
    // уезжала вверх, и вернуть её было нельзя.
    const body = el?.closest<HTMLElement>(".overlay-body");
    if (!el || !body) return;
    const r = el.getBoundingClientRect(), b = body.getBoundingClientRect();
    body.scrollTop += r.top - b.top - (b.height - r.height) / 2;
  }, [taskIndex]);
  const [busyNow, setBusy] = useState(false);
  /** Свежий ответ уже пришёл. Пока на экране прежний, всё, что пишет на сервер (расстановка, замок, ответы, печать), выключено:
   *  иначе один ход по устаревшей расстановке затирал сохранённую — общую на команду (нашёл независимый разбор 16.11). */
  const [fresh, setFresh] = useState(false);
  const busy = busyNow || !fresh;
  const [key, setKey] = useState("");
  /** Разница часов сервера и устройства (мс): паузы отмычки и печати сравниваются по часам сервера (05.11: при сбитых часах
   *  телефона кнопка «Ответить» оживала раньше, чем сервер принимал ответ, а счётчик ошибок не рос — ответы отбивались как 429). */
  const skew = useRef(serverSkew);
  const [now, setNow] = useState(() => Date.now() + serverSkew);
  /** Сцены форм: замок открылся/заклинило, районы только что встали по порядку, какой сектор печати выбит, сургуч. */
  const [lockState, setLockState] = useState<"idle" | "open" | "jam">("idle");
  const [justSolved, setJustSolved] = useState(false);
  /** Стих-подтверждение приходит один раз, в ответ на верный ответ, и не хранится: ответы решённых заданий не показываются (решение владельца 05.11). */
  const [revealOnce, setRevealOnce] = useState<{ index: number; text: string } | null>(null);
  const [struck, setStruck] = useState<number | null>(null);
  const [capResult, setCapResult] = useState<"ok" | "bad" | null>(null);

  /** Разведка стены чужого города (решение владельца 02.11): есть стена или нет, без толщины; раз в неделю, свой лимит. */
  async function scoutWall() {
    setBusy(true);
    try {
      const r = await api<{ hasWall: boolean }>(`/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}/scout-wall`, { method: "POST" });
      notify(r.hasWall ? t("Разведка: у города есть стена") : t("Разведка: стены нет"));
      await load(); onChanged();
    } catch (e) { notify(e instanceof ApiError ? e.message : t("Ошибка сети"), "bad"); }
    finally { setBusy(false); }
  }
  const load = useCallback(() => apiReady<MyCityDto>(url).then((c) => {
    if (typeof c.now === "number") serverSkew = skew.current = c.now - Date.now();
    // На экране был прежний ответ: черновик расстановки команды мог измениться — берём свежий, если игрок ещё ничего не двигал.
    if (stale.current && !touched.current) { const d = orderDraftOf(c); if (d) setOrder(d); }
    stale.current = false;
    setCity(c); setFresh(true); setNow(Date.now() + skew.current); setError(null);
  }).catch((e) => {
    setError(e instanceof ApiError ? e.message : t("Ошибка сети"));
    // Город больше не наш к показу (не дошли, нет такого): прежний ответ с экрана убираем.
    if (e instanceof ApiError && (e.status === 403 || e.status === 404)) setCity(null);
  }), [url]);
  useEffect(() => { if (!readOnly) void load(); }, [load, version, readOnly]);
  useEffect(() => { const tm = setInterval(() => setNow(Date.now() + skew.current), 1000); return () => clearInterval(tm); }, []);
  useEffect(() => { if (city && !order) { const d = orderDraftOf(city); if (d) setOrder(d); } }, [city, order]);
  const saveDraft = useDraftSaver(`/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}/draft`, url);

  const book = BOOK_BY_CODE.get(city?.node.bookCode ?? preview?.bookCode ?? "");
  const districts = city?.content?.districts ?? [];
  const byId = useMemo(() => new Map(districts.map((d) => [d.id, d])), [districts]);
  const done = city?.state.doneTasks ?? [];
  const total = city?.content?.tasks.length ?? 0;
  const allDone = total > 0 && done.length >= total;
  /** Ключ после половины команды (решение владельца 05.10): задания решает каждый сам; участник считается, решив свою долю
   *  (needTasks); ключ — когда таких участников не меньше needSolvers. mine — что решил я. */
  const solvers = city?.state.solvers ?? 0, needSolvers = city?.state.needSolvers ?? 0, teamSize = city?.state.members ?? 0, needTasks = city?.state.needTasks ?? 0;
  const mine = city?.state.mySolved ?? [];
  const enoughSolvers = solvers >= needSolvers;
  /** Пауза на ключ конверта (растущая после каждого неверного ключа). */
  const cooldown = city?.state.keyLockedUntil && city.state.keyLockedUntil > now ? Math.ceil((city.state.keyLockedUntil - now) / 1000) : 0;

  async function checkOrder() {
    if (!order) return;
    setBusy(true); setError(null);
    try {
      const r = await api<{ correct: boolean; wrong: number; retryAt?: number | null }>(`/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}/order`, { method: "POST", body: JSON.stringify({ ids: order }) });
      setOrderResult(r.wrong);
      if (r.correct) {
        // Дужка открывается, затем районы окрашиваются и застывают по порядку книги.
        setLockState("open"); await sleep(900);
        notify(t("Порядок верный: районы открыты")); setOrder(null); setJustSolved(true);
      } else {
        setLockState("jam"); setTimeout(() => setLockState("idle"), 700);
        // Отмычка остывает и здесь (решение владельца 05.11): пауза растёт с каждой неверной расстановкой, как у заданий.
        notify(t("Неверно. Отмычка остывает: следующая попытка через {t}", { t: r.retryAt ? fmtPause(r.retryAt - Date.now() - skew.current) : "" }), "bad");
      }
      await load(); onChanged();
    } catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); if (e instanceof ApiError && e.status === 429) void load(); }
    finally { setBusy(false); }
  }
  async function answer(index: number, value: unknown): Promise<boolean> {
    setBusy(true); setError(null);
    try {
      const r = await api<{ correct: boolean; fragment?: string; retryAt?: number | null; wrong?: number; personal?: boolean; reveal?: string | null }>(`/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}/tasks/${index}/answer`, { method: "POST", body: JSON.stringify({ answer: value }) });
      setRevealOnce(r.correct && r.reveal ? { index, text: r.reveal } : null);
      if (r.correct && r.personal) notify(t("Верно: задание засчитано вам. Решено вами: {a} из {b}", { a: mine.length + 1, b: total }));
      else if (r.correct) { setStruck(index); notify(t("Верно. Знак шифра: {f}", { f: r.fragment ?? "" })); await sleep(900); }
      else notify(t("Неверно. Отмычка остывает: следующая попытка через {t}", { t: r.retryAt ? fmtPause(r.retryAt - Date.now() - skew.current) : "" }), "bad");
      await load(); onChanged();
      return r.correct;
    } catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); if (e instanceof ApiError && e.status === 429) void load(); return false; }
    finally { setBusy(false); }
  }
  /** Обращение в поддержку: игрок пишет только текст, город и задание сервер подставляет сам. */
  async function support(index: number, message: string): Promise<boolean> {
    setBusy(true); setError(null);
    try {
      await api(`/api/games/${gameId}/support`, { method: "POST", body: JSON.stringify({ nodeKey, taskIndex: index, message }) });
      notify(t("Обращение отправлено. Ответ придёт уведомлением и письмом."));
      await load(); return true;
    } catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); return false; }
    finally { setBusy(false); }
  }
  async function makeCapital() {
    if (!(await confirmMove())) return;
    setBusy(true); setError(null);
    try { await api(`/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}/make-capital`, { method: "POST" }); notify(t("Столица перенесена")); await load(); onChanged(); }
    catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); }
    finally { setBusy(false); }
  }
  async function hint(index: number) {
    setBusy(true); setError(null);
    try {
      const r = await api<{ ok: boolean; verses: string; text: string[]; pair?: ChiasmPairDto | null }>(`/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}/hint`, { method: "POST", body: JSON.stringify({ index }) });
      setLetter({ verses: r.verses, text: r.text, pair: r.pair ?? null });
      await load();
    }
    catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); }
    finally { setBusy(false); }
  }
  async function capture() {
    setBusy(true); setError(null);
    try {
      const r = await api<{ ok: boolean; isCapital: boolean }>(`/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}/capture`, { method: "POST", body: JSON.stringify({ key }) });
      setCapResult("ok");
      notify(r.isCapital ? t("Город ваш. Это ваша столица") : t("Город ваш"));
      setKey("");
      await sleep(700);
      await load(); onChanged();
    } catch (e) { setError(e instanceof ApiError ? e.message : t("Ошибка сети")); setCapResult("bad"); setTimeout(() => setCapResult(null), 800); if (e instanceof ApiError && (e.status === 400 || e.status === 429)) void load(); }
    finally { setBusy(false); }
  }

  const task = taskIndex != null ? city?.content?.tasks.find((x) => x.index === taskIndex) ?? null : null;
  /** Соседние задания для кнопок «назад/вперёд» в задании (предложение игроков 15.10): районы и общие задания по порядку номеров. */
  const taskOrder = useMemo(() => (city?.content?.tasks ?? []).map((x) => x.index).sort((a, b) => a - b), [city]);
  const taskPos = taskIndex != null ? taskOrder.indexOf(taskIndex) : -1;
  const prevTask = taskPos > 0 ? taskOrder[taskPos - 1]! : null;
  const nextTask = taskPos >= 0 && taskPos < taskOrder.length - 1 ? taskOrder[taskPos + 1]! : null;
  const foreign = Boolean(city?.owner && !city.state.capturedAt);
  const step = !city?.content ? 0 : !city.state.orderSolved ? 1 : !allDone ? 2 : 3;
  /** Список районов виден и после того, как команда решила всё: пока я не решил все задания сам, они открыты для моего зачёта. */
  const showDistricts = step === 2 || (step === 3 && !city?.state.capturedAt && !city?.node.ruined && mine.length < total);
  // Ночью город спит (решение владельца 03.10): сервер не отдаёт задания, знаки шифра и адресата; показываем только сон.
  const night = city?.daytime?.phase === "night";
  // Задания решаются до полуночи (решение владельца 04.10): с 22:00 до 0:00 районы и задания открыты, а знаки шифра,
  // адресат и конверт спят до 7:00. С 0:00 до 7:00 город спит целиком.
  const tasksOpen = city?.daytime?.tasksOpen ?? !night;
  const sleeping = night && !tasksOpen;
  // Пока ответа нет, то же самое известно из карты: чей город, столица ли, опустел ли.
  const known = city ? { mine: Boolean(city.state.capturedAt), owner: city.owner ? { name: city.owner.name, isCapital: Boolean(city.owner.isCapital) } : null, ruined: city.node.ruined, myCapital: city.state.isCapital }
    : preview?.city ? { mine: preview.city.captured, owner: preview.city.owner ? { name: preview.city.owner.name, isCapital: preview.city.isCapital } : null, ruined: preview.city.ruined, myCapital: preview.city.captured && preview.city.isCapital } : null;
  const statusLine = !known ? "" : known.mine ? t("Ваш город") : known.owner ? (known.owner.isCapital ? t("Столица команды «{team}»", { team: known.owner.name }) : t("Город команды «{team}»", { team: known.owner.name })) : known.ruined ? t("Опустевший город") : t("Свободный город");
  const cityType = city?.node.cityType ?? preview?.cityType;

  const head = (
    <div className="city-head" style={{ ["--city-img" as string]: `url(${IMG.city(cityType)})` }}>
      <img src={IMG.city(cityType)} alt="" />
      <div className="title">
        <h2 id="city-title">{book?.nameRu ?? t("Город")}</h2>
        <div className="status">{statusLine}{known?.myCapital && <Chip tone="solid" icon="crown">{t("Столица")}</Chip>}
          {/* Городская стена: хранителям — толщина; чужим — что разведал разведчик (решение владельца 02.11), кнопка разведки — разведчику. */}
          {city?.wall?.verses != null && city.wall.exists && <Chip tone="solid" icon="wall" title={t("Городская стена: {n}", { n: plural(city.wall.verses, ["стих", "стиха", "стихов"]) })}>{city.wall.verses}</Chip>}
          {city?.wall?.scouted && <Chip tone="solid" icon={city.wall.exists ? "wall" : "telescope"} title={t("Разведано {d}", { d: city.wall.scoutedAt ? fmtDate(city.wall.scoutedAt, { time: false }) : "" })}>{city.wall.exists ? t("стена") : t("без стены")}</Chip>}
          {city?.wall?.canScout && <button type="button" className="secondary icon sm" aria-label={t("Разведать стену")} title={city.wall.nextScoutAt ? t("Следующая разведка стен — {d}", { d: fmtDate(city.wall.nextScoutAt, { time: false }) }) : t("Разведать стену")} disabled={busy || night || Boolean(city.wall.nextScoutAt)} onClick={() => void scoutWall()}><Icon name="telescope" /></button>}
          {city?.content && <ProphetCandle availableAt={city.state.hintAvailableAt} now={now} />}
          {/* Знак ночи — маленький, в шапке города (решение владельца 04.11). */}
          {city?.content && sleeping && <NightNote inline>{t("Город спит до 7:00 по местному времени. Ночью задания, знаки шифра и конверт закрыты; утром всё откроется.")}</NightNote>}
          {city?.content && night && !sleeping && <NightNote inline>{t("До 0:00 можно расставлять районы и решать задания. Знаки шифра и конверт закрыты до 7:00 по местному времени.")}</NightNote>}</div>
        {/* Плашек команд, дошедших до города, в шапке нет (решение владельца 15.11: «оставляем „Город команды…“, две чипсы этих сносим»): кто дошёл — видно по точкам в подписи города на карте. */}
      </div>
    </div>
  );

  // Круглый план (решение владельца 06.11): экран города на весь экран, окно плана — вся оставшаяся высота.
  const planFull = Boolean(!sleeping && city?.content && city.content.plan === "spiral" && step === 1 && order && !task);
  // Ночью в свободном городе без владельца лист пуст — показываем только шапку (решение владельца 08.11); у взятого или чужого города остаются стена, проход, обмен, испытание.
  const nightEmpty = Boolean(sleeping && city?.content && (task || !(foreign || city.owner || city.state.capturedAt)));
  // Текст заданий города не выделяется и не копируется ни мышью, ни долгим нажатием (решение владельца 02.10): поля ввода — исключение.
  return (
    <Sheet size={planFull ? "full" : "md"} container={container} onClose={onClose} head={head} className={"city-sheet no-copy" + (planFull ? " plan-full" : "") + (nightEmpty || readOnly ? " night-only" : "")}>
      {error && <p className="error" role="alert">{error}</p>}
      {!city && !error && !readOnly && <LoadingState rows={4} />}
      {city && !city.content && <div className="note warn"><Icon name="alert" /><span>{t("Задания для книги «{book}» ещё готовятся. Город пока нельзя взять.", { book: book?.nameRu ?? "" })}</span></div>}

      {/* У взятого города шагов нет (решение владельца 15.11: «они не несут уже функции… когда город уже взяли»). */}
      {!sleeping && city?.content && !task && !city.state.capturedAt && (
        <ol className="steps" aria-label={t("Шаги")}>
          {[t("Порядок"), t("Районы"), t("Конверт")].map((label, i) => {
            const n = i + 1;
            const cls = n < step ? "done" : n === step ? "current" : "";
            return <li key={n} className={cls} aria-current={n === step ? "step" : undefined}><span className="num">{n}</span><span>{label}</span></li>;
          })}
        </ol>
      )}

      {!sleeping && city?.content && step === 1 && order && (() => {
        // Отмычка остывает и на замке районов (решение владельца 05.11): пока пауза не прошла, замок не провернуть.
        const olock = city.state.orderLock ?? null, steps = city.state.pauseSteps;
        const olocked = olock?.lockedUntil != null && olock.lockedUntil > now;
        const onext = steps[Math.min(olock?.wrong ?? 0, steps.length - 1)] ?? 20;
        return (
        <section className="step-body">
          <h3>{t("Расставьте районы по порядку книги")}</h3>
          {city.content.plan === "spiral" ? (
            <SpiralCity districts={districts} slots={order.map((x) => (x === "-" ? null : x))} style={cityStyleFromQuery()} onChange={(s) => { const ids = s.map((x) => x ?? "-"); touched.current = true; setOrder(ids); setOrderResult(null); saveDraft({ order: ids }); }} disabled={busy || lockState === "open"} state={lockState} pinsWrong={orderResult}
              hint={olock && olock.wrong > 0 && !olocked ? t("Ошибок подряд: {n} · следующая пауза {t}", { n: olock.wrong, t: fmtPause(onext * 1000) }) : city.state.orderAttempts > 0 ? t("Попыток: {k}", { k: city.state.orderAttempts }) : t("Расставьте районы по порядку книги: нажмите участок и выберите для него район.")}
              help={t("Город можно приближать щипком или двойным нажатием и двигать пальцем. Когда все участки заняты — проверните замок: он скажет, сколько районов не на месте, но не каких.")} />
          ) : <LockRings ids={order} labels={new Map(districts.map((d) => [d.id, d.title]))} sub={new Map(districts.map((d) => [d.id, d.summary]))} onChange={(ids) => { touched.current = true; setOrder(ids); setOrderResult(null); saveDraft({ order: ids }); }} disabled={busy || lockState === "open"} state={lockState} pinsWrong={orderResult}
            hint={olock && olock.wrong > 0 && !olocked ? t("Ошибок подряд: {n} · следующая пауза {t}", { n: olock.wrong, t: fmtPause(onext * 1000) }) : city.state.orderAttempts > 0 ? t("Попыток: {k}", { k: city.state.orderAttempts }) : t("Стрелки двигают район вверх и вниз. Готово — проверните замок.")}
            help={t("Замок скажет, сколько штифтов не село, но не каких.")} />}
          {olocked && olock && (
            <div className="note bad lock-note">
              <div className="row nowrap"><PickCooling until={olock.lockedUntil!} now={now} label={t("Отмычка остывает")} total={(steps[Math.min(Math.max(olock.wrong - 1, 0), steps.length - 1)] ?? 20) * 1000} /></div>
              <span className="small">{t("Следующая попытка через {t}.", { t: fmtPause(olock.lockedUntil! - now) })}</span>
            </div>
          )}
          <div className="actions"><button type="button" disabled={busy || lockState === "open" || olocked || order.includes("-")} onClick={() => void checkOrder()}><Icon name="lock" />{t("Провернуть замок")}</button></div>
        </section>
        );
      })()}

      {!sleeping && city?.content && step >= 2 && !task && (
        <section className="step-body">
          {showDistricts && <div className="row between nowrap step-head"><h3>{step === 2 ? t("Решите задание в каждом районе") : t("Решите задания сами: это ваш зачёт для ключа")}</h3></div>}
          {showDistricts && (
            <ul className="districts">
              {districts.map((d) => {
                const i = d.index ?? 0;
                // Галочка — решено мной; полупрозрачная — командой, но не мной: можно решить для своего зачёта (решение владельца 05.10).
                const ok = mine.includes(i), teamOk = done.includes(i) && !ok;
                const locked = isLocked(city.state.locks, i, now);
                const hue = Math.round(20 + (300 * i) / Math.max(districts.length, 1));
                const lit = city.state.hintTasks.includes(i);
                return (
                  <li key={d.id} data-task-index={i} className={justSolved ? "reveal" : ""} style={{ ["--d-hue" as string]: hue, animationDelay: justSolved ? `${i * 90}ms` : undefined }}>
                    <button type="button" className={"district set" + (ok ? " done" : "") + (teamOk ? " team-done" : "") + (locked ? " locked" : "") + (lit ? " lit" : "")} onClick={() => setTaskIndex(i)} aria-label={`${i + 1}. ${d.title} · ${ok ? t("выполнено") : teamOk ? t("решено командой, вами ещё нет") : locked ? t("закрыто") : t("не выполнено")}`}>
                      <span className="num">{i + 1}</span>
                      <span className="body"><span className="d-title">{d.title} <span className="muted">{d.verses}</span>{city?.content?.tasks[i]?.type === "todo" && <span className="muted small"> · {t("задание готовится")}</span>}</span><span className="d-sum muted">{d.summary}</span></span>
                      {lit && <span className="window" title={t("Подсказка пророка открыта")} aria-hidden="true" />}
                      <span className={"check" + (ok ? " on" : "") + (teamOk ? " half" : "")}><Icon name={ok || teamOk ? "check" : locked ? "lock" : "chevron"} /></span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {showDistricts && city.content.tasks.some((x) => x.index >= districts.length) && (
            <>
              <h3 className="mt-4">{t("Задания по всей книге")}</h3>
              <ul className="districts">
                {city.content.tasks.filter((x) => x.index >= districts.length).map((x) => {
                  const ok = mine.includes(x.index), teamOk = done.includes(x.index) && !ok;
                  const locked = isLocked(city.state.locks, x.index, now);
                  return (
                    <li key={"x" + x.index} data-task-index={x.index}>
                      <button type="button" className={"district extra" + (ok ? " done" : "") + (teamOk ? " team-done" : "") + (locked ? " locked" : "")} onClick={() => setTaskIndex(x.index)}>
                        <span className="num">{x.index + 1}</span>
                        <span className="body"><span className="d-title">{x.scope === "book" ? t("По всей книге") : t("По нескольким районам")}</span><span className="d-sum muted one">{x.prompt.length > 90 ? x.prompt.slice(0, 90) + "…" : x.prompt}</span></span>
                        <span className={"check" + (ok ? " on" : "") + (teamOk ? " half" : "")}><Icon name={ok || teamOk ? "check" : locked ? "lock" : "chevron"} /></span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {step === 3 && !city.state.capturedAt && !foreign && !night && enoughSolvers && <h3>{t("Получите конверт с ключом")}</h3>}
          {/* Ключ после половины команды (решение владельца 05.10): строка видна с первого задания, чтобы команда делила задания заранее.
              В городе другой команды строки нет: ключом его не взять, только испытанием (случай владельца 03.11 — после потери
              Псалтири участница видела «для ключа нужно 5», хотя ключ там уже не принимается). */}
          {needSolvers > 0 && !city.state.capturedAt && !city.node.ruined && !foreign && (
            <p className={"meta-line solvers-line" + (allDone && !enoughSolvers ? " warn" : "")}>
              {/* Решение владельца 15.11: на виду — значок людей и процент решивших свою долю; счёт, «хватает ли для ключа» и правило — в окошке по нажатию на значок. */}
              <HelpPopup name={t("Решили свою долю: {a} из {b}", { a: solvers, b: teamSize })} className="solvers-pop"
                trigger={/* Значок с числом — плашка, как остальные «значки-цифры» с окошком по нажатию (решение владельца 24.10): видно, что нажимается. */ <Chip icon="users">{teamSize > 0 ? Math.round((100 * solvers) / teamSize) : 0}{"\u00A0"}%</Chip>}>
                <p className="solvers-facts">{t("Свою долю решили: {a} из {b} в команде", { a: solvers, b: teamSize })} · {enoughSolvers ? t("для ключа хватает") : t("для ключа нужно {c}", { c: needSolvers })}<br />{t("Ваши задания: {x} из {y}", { x: mine.length, y: total })}</p>
                <p>{t("Задания решает каждый сам: после первого верного ответа знак шифра открыт команде, но задание можно решить и после этого, для своего зачёта. Участник считается, когда решил не меньше {n} заданий города; ключ конверта можно ввести, когда таких участников не меньше половины команды.", { n: needTasks })}</p>
              </HelpPopup>
            </p>
          )}
          {!allDone && (
            <div className="cipher">
              <CipherSeal fragments={city.content.fragments} struck={struck} />
              <div className="cipher-side">
                <span className="strong">{t("Печать города")}<Help>{t("Каждый решённый район выбивает на печати свой знак. Когда соберутся все — откроется конверт.")}</Help></span>
                <span className="hint">{t("Знаков: {a} из {b}", { a: done.length, b: total })}</span>
                <span className="letters sr-only">{city.content.fragments.map((f) => f ?? "·").join(" ")}</span>
              </div>
            </div>
          )}
          {allDone && !night && !enoughSolvers && !city.node.ruined && !city.state.capturedAt && !foreign && (
            <div className="note warn"><Icon name="users" /><span>{t("Все знаки открыты, но ключ ждёт: не меньше {c} участников должны решить каждый хотя бы {n} заданий, пока таких {a}. Задания можно решать и после того, как команда открыла знак: откройте район с полупрозрачной галочкой.", { c: needSolvers, n: needTasks, a: solvers })}</span></div>
          )}
          {/* У взятого города конверта со сломанной печатью и свитка «Город ваш» нет (решение владельца 15.11: «вообще убрать»);
              он виден только в ту минуту, когда ключ подошёл, — пока лист не закрыли. */}
          {allDone && !night && (!city.state.capturedAt || capResult === "ok") && (enoughSolvers || city.node.ruined || Boolean(city.state.capturedAt) || foreign) && (
            <div className="capture">
              {city.node.ruined && !city.owner && !city.state.capturedAt && <div className="note warn"><Icon name="info" /><span>{t("Город опустел: его можно занять без конверта.")}</span></div>}
              <WaxEnvelope fragments={city.content.fragments} cipher={city.content.fragments.map((f) => f ?? "·").join("")}
                recipientText={(city.recipient ? t("Кому: «{label}» ({kind}). Назовите шифр — получите конверт.", { label: city.recipient.label, kind: kindLabel(city.recipient.kind) }) : t("Назовите шифр тому, к кому вас направили, — получите конверт.")) + (city.state.capturedAt ? "" : " " + t("После визита капитан в тот же день сдаёт отчёт: кто ездил, что сделали, фото."))}
                codeRule={city.content.codeRule} keyValue={key} onKey={setKey} onBreak={() => void capture()} busy={busy} cooldown={cooldown} ruined={city.node.ruined && !city.owner} result={capResult}
                captured={city.state.capturedAt ? { isCapital: city.state.isCapital, secondCapital: city.state.secondCapital } : null}
                ownedBy={city.owner && !city.state.capturedAt ? { name: city.owner.name, color: city.owner.color } : null} />
            </div>
          )}
          {city.visit && <VisitSection gameId={gameId} visit={city.visit} captured={Boolean(city.state.capturedAt)} isCaptain={isCaptain} onChanged={() => { void load(); onChanged(); }} />}
        </section>
      )}

      {/* Проход и испытание — свёрнутые секции; в чужом городе «Проход» первой. Запросить проход можно ещё до решения районов. */}
      {city?.content && !task && foreign && (
        <Fold icon="handshake" title={t("Проход")}>
          <PassageSection gameId={gameId} nodeKey={nodeKey} version={version} given={passages} onChanged={onChanged} />
        </Fold>
      )}
      {/* Стена своего города (решение владельца 01.11): кладка, кнопка «+» — сдать блок. */}
      {city?.content && !task && city.state.capturedAt && (
        <Fold icon="wall" title={t("Стена")}>
          <WallSection gameId={gameId} nodeKey={nodeKey} version={version} asleep={night || Boolean(city.daytime?.storm?.active)} onChanged={onChanged} />
        </Fold>
      )}
      {/* Проходы через свой город — такой же свёрнутый раздел, как «Стена» (решение владельца 15.11): кто просил пройти и что ответили. */}
      {city?.content && !task && city.state.capturedAt && <CityPassages gameId={gameId} nodeKey={nodeKey} version={version} given={passages} onChanged={onChanged} />}
      {/* Обмен городами — такая же свёрнутая секция, как «Стена» и «Испытание» (решение владельца 04.11: «перенести этот раздел в сами города… расположить именно в такую же штуку»); столицу не обменивают. */}
      {city?.content && !task && city.state.capturedAt && !city.state.isCapital && onTrade && (
        <details className="disclose">
          <summary><Icon name="handshake" />{t("Обмен")}<Icon name="chevron-down" className="chev" /></summary>
          <p className="muted small">{t("Посол выставляет этот город другой команде; её посол предлагает свой город взамен. Сделки — в «Командах».")}</p>
          <div className="actions"><button type="button" className="secondary" disabled={busy} onClick={onTrade}><Icon name="handshake" />{t("Обменять город")}</button></div>
        </details>
      )}
      {city?.content && !task && (city.owner || city.state.capturedAt) && (
        <Fold icon="wave" title={t("Испытание")}>
          <WarSection gameId={gameId} nodeKey={nodeKey} teamId={teamId} isCaptain={isCaptain} canAlly={canAlly} version={version} onChanged={onChanged} members={members} meId={meId} canFor={canFor} />
        </Fold>
      )}
      {/* «Перенести столицу сюда» — квадратная кнопка со значком, текст — за «?» в её углу, по образцу кнопок карточки дела;
          стоит ниже разделов «Стена», «Обмен», «Испытание» (решения владельца 15.11). */}
      {!sleeping && city?.content && step >= 2 && !task && city.state.capturedAt && !city.state.isCapital && isCaptain && (
        <div className="actions deed-acts city-acts">
          <SquareAction icon="crown" disabled={busy || Boolean(city.team.capitalMovedAt)} label={t("Перенести столицу сюда")}
            help={t("Один раз за игру. Пока на столицу брошен вызов или стоит очередь, перенести её нельзя.") + (city.team.capitalMovedAt ? " " + t("Перенос уже использован.") : "")} onClick={() => void makeCapital()} />
        </div>
      )}
      {!sleeping && city?.content && task && (
        <TaskView key={task.index} task={task} onPrev={prevTask != null ? () => setTaskIndex(prevTask) : null} onNext={nextTask != null ? () => setTaskIndex(nextTask) : null} teamDone={done.includes(task.index)} fragments={city.content.fragments} district={districts.find((d) => d.index === task.index)} groupTitles={task.groupDistricts?.map((n) => districts.find((d) => d.index === n - 1)?.title ?? String(n)) ?? null} done={mine.includes(task.index)} fragment={city.content.fragments[task.index] ?? null} busy={busy} cooldown={cooldown} onBack={() => setTaskIndex(null)} onAnswer={(v) => answer(task.index, v)}
          reveal={revealOnce?.index === task.index ? revealOnce.text : null} hintsUsed={city.state.hintTasks.filter((x) => x === task.index).length} canHint={city.team.gameRole === "PROPHET"} onHint={() => hint(task.index)} gameId={gameId} nodeKey={nodeKey} draft={city.state.taskDrafts?.[String(task.index)]} fresh={fresh}
          lock={city.state.locks.find((l) => l.index === task.index) ?? null} support={city.state.support.filter((r) => r.taskIndex === task.index)} pauseSteps={city.state.pauseSteps} now={now} onSupport={(m) => support(task.index, m)} notify={notify} />
      )}
      {letter && (
        <Sheet title={t("Письмо пророка")} onClose={() => setLetter(null)} size="md" foot={<button type="button" onClick={() => setLetter(null)}>{t("Прочитал")}</button>}>
          <div className="hint-box prophet-letter no-copy">
            {letter.pair ? (<>
              {/* Хиазм: письмо показывает одну зеркальную пару строк с буквами мест, чтобы команда поняла принцип (решение владельца 05.11). */}
              <div className="letter-head"><Icon name="mail" /><span className="strong">{t("хиазм: пара {a} и {b}", { a: letter.pair.mark, b: `${letter.pair.mark}′` })}</span></div>
              <div className="letter-pair">
                <p><b className="ch-mark man">{letter.pair.mark}</b><span>{letter.pair.first}</span></p>
                <p><b className="ch-mark god">{`${letter.pair.mark}′`}</b><span>{letter.pair.second}</span></p>
              </div>
              <p>{t("{a} — {k}-я строка от начала, {b} — {k}-я от конца: вторая половина отражает первую. Так же стоят и остальные пары.", { a: letter.pair.mark, b: `${letter.pair.mark}′`, k: String(letter.pair.place) })}</p>
              <p className="small">{t("Пара {k} из {n}.", { k: letter.pair.step, n: letter.pair.n })} {letter.pair.step < letter.pair.n ? t("Следующую пару откроет новая свеча.") : t("Это последняя пара.")}</p>
            </>) : (<>
              <div className="letter-head"><Icon name="mail" /><span className="strong">{t("текст района {verses}", { verses: letter.verses })}</span></div>
              {letter.text.map((x, i) => <p key={i}>{x}</p>)}
            </>)}
            <div className="muted small letter-sign">{t("Письмо показывается один раз и исчезает: перепишите нужное и расскажите команде.")}</div>
          </div>
        </Sheet>
      )}
    </Sheet>
  );
}

const isLocked = (locks: TaskLockDto[], index: number, now: number) => locks.some((l) => l.index === index && l.lockedUntil != null && l.lockedUntil > now);

/** Пара строк хиазма в письме пророка: буква места (Б), строки первой и второй половины, номер пары от начала, число пар и номер письма. */
type ChiasmPairDto = { mark: string; first: string; second: string; place: number; n: number; step: number };

function TaskView({ task, onPrev, onNext, teamDone = false, fragments, district, groupTitles, done, fragment, busy, onBack, onAnswer, reveal = null, hintsUsed, canHint, onHint, gameId, nodeKey, lock, support, pauseSteps, now, onSupport, notify, draft, fresh }: { /** Свежий ответ города уже пришёл (до него на экране прежний, и расстановка не нажимается). */ fresh: boolean; /** Соседние задания: кнопки «назад/вперёд» в шапке задания (15.10); null — края списка. */ onPrev: (() => void) | null; onNext: (() => void) | null; /** Команда уже открыла знак этого задания, а я ещё не решал: решаю для своего зачёта (решение владельца 05.10). */ teamDone?: boolean; /** Черновик расстановки для задания «по порядку» (общий для команды). */ draft?: string[]; task: CityTaskDto; fragments: Array<string | null>; district?: { title: string; verses: string; summary?: string }; groupTitles: string[] | null; done: boolean; fragment: string | null; busy: boolean; cooldown: number; onBack: () => void; onAnswer: (v: unknown) => Promise<boolean>; /** Стих-подтверждение, один раз сразу после верного ответа (05.11); сервер его не хранит. */ reveal?: string | null; /** Сколько писем пророка к заданию уже открыто: обычно 0 или 1, к хиазму — по паре на свечу (05.11). */ hintsUsed: number; canHint: boolean; onHint: () => void; gameId: string; nodeKey: string; lock: TaskLockDto | null; support: SupportItemDto[]; pauseSteps: number[]; now: number; onSupport: (message: string) => Promise<boolean>; notify: (text: string, tone?: "bad") => void }) {
  /** Отмычка остывает: растущая пауза на это задание после неверного ответа (решение владельца 18.09). */
  const locked = lock?.lockedUntil != null && lock.lockedUntil > now;
  useAwayCounter(done ? null : `/api/games/${gameId}/my-city/${nodeKey}/tasks/${task.index}/focus`);
  const cooldown = 0;
  const nextPause = pauseSteps[Math.min(lock?.wrong ?? 0, pauseSteps.length - 1)] ?? 20;
  /** Вставка из буфера отключена (решение владельца): ответ набирается вручную. */
  const noPaste = (e: React.ClipboardEvent | React.DragEvent) => { e.preventDefault(); notify(t("Вставка отключена: наберите ответ вручную"), "bad"); };
  const openRequest = support.find((r) => r.status === "OPEN") ?? null;
  const lastReply = openRequest ? null : support.find((r) => r.status === "CLOSED") ?? null;
  const [supportText, setSupportText] = useState("");
  const [supportForm, setSupportForm] = useState(false);
  /** Стихи письма — из ответа сервера: для задания по группе районов это районы группы, а не район с номером задания. */
  const [text, setText] = useState("");
  const [choice, setChoice] = useState<number | null>(null);
  const [order, setOrder] = useState<string[]>(task.type === "order" ? validDraft(draft, task.items.map((i) => i.id)) : []);
  /** Несколько расстановок (05.11): порядок id в каждой группе; черновик — общий плоский список. */
  const [groups, setGroups] = useState<string[][]>(task.type === "orders" ? ordersDraft(draft, task.groups.map((g) => g.items.map((i) => i.id))) : []);
  /** Хиазм (05.11): строки по местам прочтения, пустое место — null; черновик хранит «-» вместо пустого. */
  const [slots, setSlots] = useState<Array<string | null>>(task.type === "chiasm" ? chiasmDraft(draft, task.items.map((i) => i.id), task.n * 2) : []);
  const saveDraft = useDraftSaver(`/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}/draft`, `/api/games/${gameId}/my-city/${encodeURIComponent(nodeKey)}`);
  // Свежий ответ города пришёл уже при открытом задании: расстановку берём из него (до этого она не нажималась).
  const freshWas = useRef(fresh);
  useEffect(() => {
    if (!fresh || freshWas.current) return;
    freshWas.current = true;
    if (task.type === "order") setOrder(validDraft(draft, task.items.map((i) => i.id)));
    if (task.type === "orders") setGroups(ordersDraft(draft, task.groups.map((g) => g.items.map((i) => i.id))));
    if (task.type === "chiasm") setSlots(chiasmDraft(draft, task.items.map((i) => i.id), task.n * 2));
  }, [fresh]); // eslint-disable-line react-hooks/exhaustive-deps
  const [words, setWords] = useState<string[] | null>(null);
  /** Итог последней отправки — для сцены формы (весы выравниваются, замок заклинивает); сбрасывается при смене ответа. */
  const [result, setResult] = useState<"ok" | "bad" | null>(null);
  const itemText = useMemo(() => (task.type === "order" ? new Map(task.items.map((i) => [i.id, i.text])) : task.type === "orders" ? new Map(task.groups.flatMap((g) => g.items.map((i) => [i.id, i.text] as [string, string]))) : new Map<string, string>()), [task]);
  const gap = useMemo(() => (task.type === "text" ? findGap(task.prompt) : null), [task]);
  const value = task.type === "choice" ? choice ?? 0 : task.type === "order" ? order : task.type === "orders" ? groups.flat() : task.type === "chiasm" ? slots : task.type === "crossword" ? words : text.trim();
  const filled = task.type === "choice" ? true : task.type === "order" ? order.length > 0 : task.type === "orders" ? groups.length > 0 : task.type === "chiasm" ? slots.every(Boolean) : task.type === "crossword" ? words != null : text.trim().length > 0;
  const canSend = !done && !busy && cooldown === 0 && !locked && filled;
  const send = async () => { const ok = await onAnswer(value); setResult(ok ? "ok" : "bad"); if (!ok) setTimeout(() => setResult(null), 900); };
  const scope = task.scope === "book" ? t("По всей книге") : task.scope === "group" ? t("По районам: {list}", { list: groupTitles?.join(", ") ?? "" }) : t("По этому району");
  const title = task.scope === "district" && district ? [t("Район {n}", { n: task.index + 1 }), district.title, district.verses].filter(Boolean).join(" · ") : t("Задание {n}", { n: task.index + 1 });
  const why = locked ? t("Отмычка остывает") : null;
  return (
    <div className="task-view" onContextMenu={(e) => e.preventDefault()} onCopy={(e) => e.preventDefault()} onCut={(e) => e.preventDefault()} onDragStart={(e) => e.preventDefault()}>
      <div className="row between nowrap">
        <button type="button" className="ghost back-btn" onClick={onBack}><Icon name="back" />{t("К районам")}</button>
        <div className="task-nav">
          <button type="button" className="secondary sm icon" disabled={!onPrev} onClick={() => onPrev?.()} aria-label={t("Предыдущее задание")} title={t("Предыдущее задание")}><Icon name="chevron" className="flip" /></button>
          <button type="button" className="secondary sm icon" disabled={!onNext} onClick={() => onNext?.()} aria-label={t("Следующее задание")} title={t("Следующее задание")}><Icon name="chevron" /></button>
        </div>
        <CipherSeal fragments={fragments} size={44} className="corner" />
      </div>
      <h3 className="mt-2">{title}</h3>
      <p className="scope">{scope}</p>
      {task.scope === "district" && district?.summary && (
        <details className="disclose sm">
          <summary><Icon name="book" />{t("Пересказ района")}<Icon name="chevron-down" className="chev" /></summary>
          <p className="small muted">{district.summary}</p>
        </details>
      )}
      {/* Хиазм (05.11): краткое объяснение, что это такое, — над вопросом. */}
      {task.type === "chiasm" && (
        <details className="disclose sm chiasm-intro" open>
          <summary><Icon name="info" />{t("Что такое хиазм")}<Icon name="chevron-down" className="chev" /></summary>
          <p className="small muted">{task.intro}</p>
        </details>
      )}
      {!(task.type === "text" && gap && !done) && <p className="prompt no-copy" onCopy={(e) => e.preventDefault()}>{task.prompt}</p>}
      {/* Стих-подтверждение (решение владельца 05.11): только в момент верного ответа; после перезахода ответы решённых заданий не показываются. */}
      {reveal && <div className="note info reveal"><Icon name="book" /><span>{reveal}</span></div>}
      {!done && !locked && (lock?.wrong ?? 0) > 0 && <p className="muted small">{t("Ошибок подряд: {n} · следующая пауза {t}", { n: lock!.wrong, t: fmtPause(nextPause * 1000) })}</p>}
      {locked && lock && (
        <div className="note bad lock-note">
          <div className="row nowrap"><PickCooling until={lock.lockedUntil!} now={now} label={t("Отмычка остывает")} total={(pauseSteps[Math.min(Math.max(lock.wrong - 1, 0), pauseSteps.length - 1)] ?? 20) * 1000} /></div>
          <span className="small">{t("Следующая попытка через {t}.", { t: fmtPause(lock.lockedUntil! - now) })}</span>
        </div>
      )}
      {openRequest && <div className="note info"><Icon name="send" /><span>{t("Обращение в поддержку отправлено {d}. Ждём ответа.", { d: fmtDate(new Date(openRequest.createdAt).toISOString()) })}</span></div>}
      {lastReply && !done && <div className="note info"><Icon name="info" /><span>{t("Ответ поддержки: {a}", { a: lastReply.reply || t("обращение рассмотрено") })}</span></div>}
      {!done && !openRequest && !supportForm && <p className="mt-2 support-link"><button type="button" className="ghost sm" onClick={() => setSupportForm(true)}><Icon name="send" />{t("Написать в поддержку")}</button></p>}
      {supportForm && (
        <div className="support-form card flat">
          <p className="small"><strong>{t("Обращение в поддержку")}</strong></p>
          <label htmlFor="support-text">{t("Сообщение")}</label>
          <textarea id="support-text" value={supportText} onChange={(e) => setSupportText(e.target.value)} maxLength={1000} rows={3} autoFocus placeholder={t("Что не так? Город и задание подставятся сами.")} />
          <div className="actions row mt-2">
            <button type="button" disabled={busy || supportText.trim().length < 5} onClick={() => void onSupport(supportText.trim()).then((ok) => { if (ok) { setSupportForm(false); setSupportText(""); } })}><Icon name="send" />{t("Отправить")}</button>
            <button type="button" className="secondary icon" aria-label={t("Отмена")} title={t("Отмена")} onClick={() => setSupportForm(false)}><Icon name="x" /></button>
          </div>
        </div>
      )}
      {/* Хиазм: каждая свеча открывает новую пару, пока не откроются все (решение владельца 05.11); обычное задание — одно письмо. */}
      {hintsUsed > 0 && <p className="note info"><Icon name="sparkle" /><span>{task.type === "chiasm" ? t("Пророк открыл пар хиазма: {k} из {n}.", { k: hintsUsed, n: task.n }) + (hintsUsed < task.n ? " " + t("Следующую откроет новая свеча.") : "") : t("Подсказка пророка к этому заданию уже показана: она видна один раз.")}</span></p>}
      {task.type !== "todo" && hintsUsed < (task.type === "chiasm" ? task.n : 1) && !done && canHint && <p className="mt-2 row nowrap"><button type="button" className="secondary" disabled={busy} onClick={onHint}><Icon name="sparkle" />{t("Свеча пророка")}</button><Help>{task.type === "chiasm" ? t("Каждая свеча, раз в неделю, открывает новую пару строк хиазма. Видит только пророк.") : t("Раз в неделю открывает текст района. Видит только пророк.")}</Help></p>}
      {done ? (<>
        {/* Ответ решённого задания не показывается (решение владельца 05.11): только «выполнено» и знак шифра. */}
        <div className="note ok"><Icon name="check" /><span>{t("Выполнено. Знак шифра: {f}", { f: fragment ?? "" })}</span></div></>
      ) : task.type === "todo" ? (
        <div className="note info"><Icon name="clock" /><span>{t("Задание для этого района ещё готовится: район уже можно поставить на место, а ответить — позже.")}</span></div>
      ) : (
        <div className="answer">
          {teamDone && <div className="note info"><Icon name="users" /><span>{t("Команда уже открыла знак этого задания: {f}. Решите его сами, чтобы оно пошло в ваш зачёт для ключа.", { f: fragment ?? "" })}</span></div>}
          {task.type === "number" && <div className="field"><label htmlFor="answer-num">{t("Число")}</label><input id="answer-num" type="number" inputMode="numeric" value={text} onChange={(e) => setText(e.target.value)} onPaste={noPaste} onDrop={noPaste} autoComplete="off" /></div>}
          {task.type === "text" && gap && <BurntScroll gap={gap} value={text} onChange={setText} disabled={locked} onPaste={noPaste} />}
          {task.type === "text" && !gap && <div className="field"><label htmlFor="answer-text">{t("Ответ")}</label><input id="answer-text" className="full" value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" autoCorrect="off" spellCheck={false} onPaste={noPaste} onDrop={noPaste} /></div>}
          {task.type === "choice" && <LockChoice options={task.options} choice={choice} onPick={(i) => { setChoice(i); setResult(null); }} disabled={locked || busy} state={result === "ok" ? "open" : result === "bad" ? "jam" : "idle"} />}
          {task.type === "order" && <LockRings ids={order} labels={itemText} onChange={(ids) => { setOrder(ids); setResult(null); saveDraft({ taskIndex: task.index, ids }); }} disabled={locked || busy} state={result === "ok" ? "open" : result === "bad" ? "jam" : "idle"} pinsWrong={result === "bad" ? -1 : null} strips />}
          {task.type === "orders" && task.groups.map((g, gi) => (
            <LockRings key={gi} title={g.title} compact strips ids={groups[gi] ?? []} labels={itemText} onChange={(ids) => { const next = groups.map((x, j) => (j === gi ? ids : x)); setGroups(next); setResult(null); saveDraft({ taskIndex: task.index, ids: next.flat() }); }} disabled={locked || busy} state={result === "ok" ? "open" : result === "bad" ? "jam" : "idle"} pinsWrong={result === "bad" && gi === task.groups.length - 1 ? -1 : null} />
          ))}
          {task.type === "crossword" && <Crossword rows={task.rows} cols={task.cols} words={task.words} onChange={setWords} disabled={locked || busy} onPaste={noPaste} />}
          {task.type === "chiasm" && <ChiasmBoard items={task.items} slots={slots} n={task.n} center={task.center} look={task.look} onChange={(s) => { setSlots(s); setResult(null); saveDraft({ taskIndex: task.index, ids: s.map((x) => x ?? "-") }); }} disabled={locked || busy} state={result === "ok" ? "open" : result === "bad" ? "jam" : "idle"} />}
          {why && <p className="hint" aria-live="polite">{why}</p>}
          <div className="actions">
            <button type="button" disabled={!canSend} onClick={() => void send()}><Icon name={task.type === "choice" || task.type === "order" || task.type === "orders" ? "lock" : task.type === "chiasm" ? "check" : "send"} />{task.type === "choice" || task.type === "order" || task.type === "orders" ? t("Провернуть замок") : task.type === "chiasm" ? t("Сложить хиазм") : t("Ответить")}</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Черновик годится, если это перестановка ровно тех же id; иначе исходный порядок. */
/** Черновик хиазма: длина по числу мест, «-» — пусто, остальные — id строк без повторов; иначе пустая доска. */
function chiasmDraft(draft: string[] | undefined, ids: string[], len: number): Array<string | null> {
  const empty = Array.from({ length: len }, () => null);
  if (!draft || draft.length !== len) return empty;
  const set = new Set(ids);
  const used = draft.filter((x) => x !== "-");
  if (!used.every((x) => set.has(x)) || new Set(used).size !== used.length) return empty;
  return draft.map((x) => (x === "-" ? null : x));
}
/** Черновик нескольких расстановок (05.11): общий плоский список id делится по группам, у каждой — проверка полноты. */
function ordersDraft(draft: string[] | undefined, groups: string[][]): string[][] {
  if (!draft || draft.length !== groups.reduce((n, g) => n + g.length, 0)) return groups;
  return groups.map((g) => { const set = new Set(g); return validDraft(draft.filter((x) => set.has(x)), g); });
}
/** Черновик круглого города (06.11): участки по порядку, «-» — пустой; битый черновик — все участки пусты. */
function spiralDraft(draft: string[] | undefined, ids: string[]): string[] {
  const empty = ids.map(() => "-");
  if (!draft || draft.length !== ids.length) return empty;
  const set = new Set(ids); const used = draft.filter((x) => x !== "-");
  return used.every((x) => set.has(x)) && new Set(used).size === used.length ? draft : empty;
}
function validDraft(draft: string[] | undefined, ids: string[]): string[] {
  if (!draft || draft.length !== ids.length) return ids;
  const set = new Set(ids);
  return draft.every((x) => set.has(x)) && new Set(draft).size === ids.length ? draft : ids;
}
/** Отложенное сохранение черновика (400 мс после последнего перемещения; при закрытии листа — сразу). Ошибки сети молча: черновик — удобство, не прогресс. */
function useDraftSaver(url: string, cityUrl: string): (body: { order?: string[]; taskIndex?: number; ids?: string[] }) => void {
  const pending = useRef<{ order?: string[]; taskIndex?: number; ids?: string[] } | null>(null);
  const timer = useRef(0);
  const flush = useCallback(() => {
    window.clearTimeout(timer.current); timer.current = 0;
    const body = pending.current; pending.current = null;
    if (body) api(url, { method: "PUT", body: JSON.stringify(body) }).catch(() => undefined);
  }, [url]);
  useEffect(() => flush, [flush]);
  return useCallback((body) => {
    pending.current = { ...pending.current, ...body }; window.clearTimeout(timer.current); timer.current = window.setTimeout(flush, 400);
    // Сохранение черновика событий не шлёт, а город при повторном открытии показывается из запомненного ответа: правим
    // и его, иначе на миг показалась бы расстановка до этих ходов.
    const c = ready<MyCityDto>(cityUrl);
    if (c) setReady(cityUrl, { ...c, state: { ...c.state, ...(body.order ? { orderDraft: body.order } : {}), ...(body.taskIndex != null && body.ids ? { taskDrafts: { ...c.state.taskDrafts, [String(body.taskIndex)]: body.ids } } : {}) } }, { persist: false });
  }, [flush, cityUrl]);
}

/**
 * Отчёт о визите к адресату (решение владельца 22.10): кто ездил (хотя бы один), что сделали, ссылки на фото.
 * Сдаётся в тот же день до полуночи, и ночью тоже; не сдан или не принят — город свободен.
 */
function VisitSection({ gameId, visit, captured, isCaptain, onChanged }: { gameId: string; visit: VisitDto; captured: boolean; isCaptain: boolean; onChanged: () => void }) {
  const { notify } = useUi();
  const [editing, setEditing] = useState(false);
  const [went, setWent] = useState<string[]>(visit.members);
  const [text, setText] = useState(visit.text);
  const [links, setLinks] = useState<string[]>(visit.links);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameOf = (id: string) => visit.people.find((m) => m.id === id)?.name ?? "?";
  async function send() {
    setBusy(true); setError(null);
    try {
      await api(`/api/games/${gameId}/visits/${visit.id}/report`, { method: "POST", body: JSON.stringify({ members: went, text, links }) });
      notify(t("Отчёт о визите сдан: ждёт проверки администратора")); setEditing(false); onChanged();
    } catch (e) { setError(e instanceof ApiError ? (e.issues?.map((i) => i.message).join("; ") || e.message) : t("Ошибка сети")); }
    finally { setBusy(false); }
  }
  if (!captured) {
    if (visit.status === "REJECTED") return <div className="note bad"><Icon name="alert" /><span>{t("Отчёт о визите не принят: город свободен. Съездите к адресату ещё раз, введите ключ и сдайте новый отчёт.")}{visit.adminComment ? ` ${t("Причина: {c}", { c: visit.adminComment })}` : ""}</span></div>;
    if (visit.status === "EXPIRED") return <div className="note bad"><Icon name="clock" /><span>{t("Отчёт о визите не сдан в тот же день: город свободен. Съездите к адресату ещё раз, введите ключ и сдайте отчёт.")}</span></div>;
    return null;
  }
  if (visit.status === "APPROVED") return <p className="meta-line"><Icon name="check" />{t("Отчёт о визите принят")}{visit.adminComment ? ` · ${visit.adminComment}` : ""}</p>;
  if (visit.status !== "PENDING" && visit.status !== "SUBMITTED") return null;
  const form = visit.status === "PENDING" || editing;
  return (
    <div className="visit mt-3">
      <div className="row between nowrap">
        <span className="strong"><Icon name="users" /> {t("Отчёт о визите")}<Help>{t("Отчёт сдаётся в тот же день до полуночи по местному времени: кто ездил, что сделали, ссылки на фото команды и дела. Не сдан вовремя или не принят администратором — город становится свободным.")}</Help></span>
        {visit.status === "SUBMITTED" ? <Chip tone="warn" icon="clock">{t("на проверке")}</Chip> : <Chip tone="bad" icon="clock">{t("сдать до {time}", { time: fmtDate(visit.dueAt) })}</Chip>}
      </div>
      {visit.status === "PENDING" && <p className="muted small mt-1">{t("Не сдан до полуночи — город станет свободным.")}</p>}
      {!form && (
        <div className="stack-sm mt-2">
          <p className="small"><span className="muted">{t("Ездили {n} из {m}", { n: visit.members.length, m: visit.people.length })}: </span>{visit.members.map(nameOf).join(", ")}</p>
          <p className="small">{visit.text}</p>
          <p className="small">{visit.links.map((l, i) => <a key={l + i} href={l} target="_blank" rel="noopener noreferrer"><Icon name="camera" />{t("Фото")}{visit.links.length > 1 ? ` ${i + 1}` : ""} </a>)}</p>
          {isCaptain && <div className="actions"><button type="button" className="ghost sm" onClick={() => setEditing(true)}><Icon name="edit" />{t("Изменить")}</button></div>}
        </div>
      )}
      {form && !isCaptain && <p className="hint">{t("Отчёт сдаёт капитан или заместитель.")}</p>}
      {form && isCaptain && (
        <div className="mt-1">
          {/* Как в форме дела: ссылки слева, участники справа, в один ряд. */}
          <div className="deed-pair two">
            <LinksField label={t("Ссылки на фото")} links={links} onChange={setLinks} />
            <div className="field">
              <label className="label" htmlFor={"visit-people-" + visit.id}>{t("Кто ездил")} <span className="opt">{t("из {m}", { m: visit.people.length })}</span></label>
              <PeoplePicker id={"visit-people-" + visit.id} people={visit.people} value={went} onChange={setWent} empty={t("никто не отмечен")} />
            </div>
          </div>
          <div className="field">
            <label htmlFor={"visit-text-" + visit.id}>{t("Что сделали")}</label>
            <AutoGrow id={"visit-text-" + visit.id} value={text} onChange={(e) => setText(e.target.value)} placeholder={t("Что сделали у адресата: помощь по дому, молитва, общение, угощение. Сколько были.")} maxLength={4000} />
          </div>
          {error && <p className="error" role="alert">{error}</p>}
          <div className="actions">
            <button type="button" disabled={busy || went.length < visit.need || !text.trim() || links.length === 0} onClick={() => void send()}><Icon name="send" />{visit.status === "SUBMITTED" ? t("Сдать заново") : t("Сдать отчёт")}</button>
            {editing && <button type="button" className="ghost icon" aria-label={t("Отмена")} title={t("Отмена")} onClick={() => setEditing(false)}><Icon name="x" /></button>}
          </div>
        </div>
      )}
    </div>
  );
}
