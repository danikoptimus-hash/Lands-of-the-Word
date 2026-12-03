import { t } from "./i18n";
import { dropSnap, loadSnap, purgeSnaps, saveSnap } from "./persist";
export class ApiError extends Error {
  constructor(public status: number, message: string, public issues?: Array<{ path: string; message: string }>) { super(message); }
}

/** Сколько ждём ответа: чтение — 20 с, отправка — 30 с. Раньше предела не было, и на плохой связи кнопка «висела» минутами. */
const WAIT_READ = 20_000, WAIT_SEND = 30_000;
/** Отказы, после которых чтение стоит один раз повторить: ограничитель запросов прокси и перезапуск сервера при выкладке. */
const RETRY_STATUS = new Set([429, 502, 503, 504]);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Запросы первого круга уходят из index.html сразу, пока программа ещё качается и разбирается (ревизия скорости, этап 2):
 * «кто я», игры, команды, состав и карта последней игры. Здесь программа забирает их ответы — каждый один раз.
 */
function takeEarly(url: string): Promise<Response> | null {
  const box = (window as unknown as { __lotwBoot?: Record<string, Promise<Response> | undefined> }).__lotwBoot;
  const p = box?.[url];
  if (!box || !p) return null;
  delete box[url];
  return p;
}
function dropEarly(): void { try { (window as unknown as { __lotwBoot?: unknown }).__lotwBoot = undefined; } catch { /* нет окна */ } }
// Ответ, который никто не забрал за десять секунд работы программы, уже не «свежий»: открытая позже страница запросит сама
// (иначе через минуты ей достались бы «карта та же» и часы сервера из прошлого — находка независимого разбора 16.11).
if (typeof window !== "undefined") setTimeout(dropEarly, 10_000);

async function once<T>(url: string, init: RequestInit, read: boolean): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), read ? WAIT_READ : WAIT_SEND);
  try {
    // Запрос, отправленный ещё до запуска программы (index.html): берём его ответ, а не шлём второй такой же.
    const early = read && !init.signal ? takeEarly(url) : null;
    const send = () => fetch(url, {
      ...init,
      credentials: "same-origin",
      signal: init.signal ?? ctl.signal,
      // X-Lotw-Wire: карта команды приходит со справочником текстов дел (lib/mapWire.ts); то же шлёт запрос из index.html.
      headers: { "X-Lotw-Wire": "2", ...(init.body ? { "Content-Type": "application/json" } : {}), ...(init.headers ?? {}) },
    });
    let res = early ? await early.catch(send) : await send();
    let text: string;
    try { text = await res.text(); }
    catch (e) {
      // Ранний ответ оборвался посреди тела (его предел ожидания — в index.html): спрашиваем обычным запросом.
      if (!early || ctl.signal.aborted) throw e;
      res = await send(); text = await res.text();
    }
    // Прокси при отказе отдаёт не JSON (пустой ответ или страницу): это не повод падать на разборе.
    let data: { message?: string; issues?: Array<{ path: string; message: string }> } = {};
    try { data = text ? JSON.parse(text) : {}; } catch { if (res.ok) throw new ApiError(res.status, t("Ошибка запроса")); }
    if (!res.ok) throw new ApiError(res.status, data.message ?? t("Ошибка запроса"), data.issues);
    return data as T;
  } catch (e) {
    if (ctl.signal.aborted) throw new ApiError(0, t("Сервер долго не отвечает. Проверьте связь и попробуйте ещё раз."));
    throw e;
  } finally { clearTimeout(timer); }
}

/**
 * Запрос к серверу. Чтение (GET) при сбое связи, отказе ограничителя или перезапуске сервера повторяется один раз через
 * паузу; отправка не повторяется никогда — действие не должно выполниться дважды (ревизия 15.11).
 */
export async function api<T>(url: string, init: RequestInit = {}): Promise<T> {
  const read = (init.method ?? "GET").toUpperCase() === "GET";
  // Своё действие меняет данные: чтение, начатое до его ответа, другим уже не отдаётся (apiReady с `share`).
  if (!read) { try { return await once<T>(url, init, read); } finally { markChange(); } }
  try { return await once<T>(url, init, read); }
  catch (e) {
    const again = read && (e instanceof ApiError ? RETRY_STATUS.has(e.status) : e instanceof TypeError);
    if (!again) throw e;
    await pause(1200 + Math.random() * 800);
    return once<T>(url, init, read);
  }
}

/**
 * Готовые ответы разделов (решение владельца 24.10: «можем ли сделать как плитка настроек — мгновенно»): страница игры
 * запрашивает данные разделов заранее, раздел при открытии берёт их из памяти и показывает сразу, а свежий ответ
 * приходит следом и тихо подменяет цифры. Ключ — адрес запроса; память живёт, пока открыта вкладка.
 */
const READY = new Map<string, unknown>();
/** Запросы «в пути»: кто просит то же самое и готов взять уже идущий ответ (первый показ, предзагрузка), второй запрос не шлёт. */
const INFLIGHT = new Map<string, Promise<unknown>>();
/** Когда ответ пришёл с сервера (а не из снимка с прошлого запуска): по этому видно, что он свежий. */
const FRESH = new Map<string, number>();
/**
 * Номер последней известной перемены: своё действие (не чтение) или событие сервера. Чтение помнит номер, с которым ушло:
 * если с тех пор перемен не было, его ответ годится всем, кто просит то же самое (`share`), — второй такой же запрос
 * не нужен (жалоба владельца 03.12: одно «Принять» в «Проверке» давало 40 запросов, по пять одинаковых).
 */
let changeNo = 0;
const ASKED_AT = new Map<string, number>(), GOT_AT = new Map<string, number>();
export function markChange(): void { changeNo++; }
/** Поправить готовый ответ в памяти (решённая сдача ушла из перечня): раздел, открытый снова, не покажет её до свежего ответа. */
export function patchReady<T>(url: string, fn: (value: T) => T): void { if (READY.has(url)) READY.set(url, fn(READY.get(url) as T)); }
/** Поколение памяти: растёт при входе и выходе. Ответ, запрошенный до смены учётки, в память уже не пишется. */
let generation = 0;
/** Учётка, чьи ответы лежат в памяти и запоминаются между запусками (ставит AuthProvider). */
let owner: string | null = null;
/** Адреса, для которых снимка нет: хранилище второй раз не читаем (ready вызывается при каждой отрисовке). */
const NO_SNAP = new Set<string>();
export function setOwner(userId: string | null): void { if (owner !== userId) NO_SNAP.clear(); owner = userId; }
/**
 * Прежний ответ: из памяти этого сеанса, а если его там нет — снимок с прошлого запуска (lib/persist.ts). Так экран
 * показывается сразу и между запусками тоже; свежий ответ придёт следом и подменит.
 */
export function ready<T>(url: string): T | null {
  const have = READY.get(url) as T | undefined;
  if (have !== undefined) return have ?? null;
  if (!owner || NO_SNAP.has(url)) return null;
  const snap = loadSnap<T>(url, owner);
  if (snap !== null) READY.set(url, snap); else NO_SNAP.add(url);
  return snap;
}
/**
 * Положить в память готовое значение (карта после «разницы» от сервера) и запомнить его между запусками.
 * `epoch` — номер «поколения» памяти на момент, когда экран начал работу (readyEpoch): после выхода или смены аккаунта он
 * другой, и запоздалый ответ прежней учётки не записывается под именем новой. `persist: false` — только в память (на экране
 * сменились одни часы и добавки, переводить всю карту в текст ради них незачем).
 */
export function setReady(url: string, value: unknown, opts: { epoch?: number; persist?: boolean } = {}): void {
  if (opts.epoch !== undefined && opts.epoch !== generation) return;
  READY.set(url, value);
  if (owner && opts.persist !== false) saveSnap(url, owner, value, 20_000);
}
export const readyEpoch = (): number => generation;
/** Забыть ответ: сервер сказал, что его больше нет или он не наш (исключили из команды, игру удалили). */
export function forgetReady(url: string): void { READY.delete(url); FRESH.delete(url); NO_SNAP.add(url); dropSnap(url); }
/**
 * Запрос с записью ответа в память. `join` — взять ответ, который уже в пути (главная запрашивает карту заранее и тут же
 * открывает страницу команды — раньше самый тяжёлый ответ качался дважды). После своего действия `join` не ставят:
 * нужен ответ, начатый после действия.
 */
export function apiReady<T>(url: string, opts: { join?: boolean; /** не класть ответ в память (сверка «карта та же») */ keep?: boolean; /** взять идущий или пришедший за последние 2 с ответ, если он запрошен после последней перемены (markChange) */ share?: boolean } = {}): Promise<T> {
  const going = INFLIGHT.get(url);
  if (going && opts.join) return going as Promise<T>;
  if (opts.share) {
    if (going && ASKED_AT.get(url) === changeNo) return going as Promise<T>;
    const got = FRESH.get(url);
    if (!going && got !== undefined && Date.now() - got < 2000 && GOT_AT.get(url) === changeNo && READY.has(url)) return Promise.resolve(READY.get(url) as T);
  }
  // «Взять тот, что в пути» годится и для ответа, пришедшего только что: главная запросила состав заранее, ответ успел прийти,
  // а страница команды открылась секундой позже — второй такой же запрос не нужен.
  const at = FRESH.get(url);
  if (opts.join && at !== undefined && Date.now() - at < 5000 && READY.has(url)) return Promise.resolve(READY.get(url) as T);
  const gen = generation, asked = changeNo;
  const p: Promise<T> = api<T>(url).then((r) => { if (gen === generation && opts.keep !== false) { READY.set(url, r); FRESH.set(url, Date.now()); GOT_AT.set(url, asked); if (owner) saveSnap(url, owner, r); } return r; }).finally(() => { if (INFLIGHT.get(url) === p) INFLIGHT.delete(url); });
  INFLIGHT.set(url, p); ASKED_AT.set(url, asked);
  return p;
}
/** Запросить заранее то, чего ещё нет в памяти и что ещё не в пути; ошибки молча (раздел запросит сам при открытии). */
export function prefetch(urls: string[]): void { for (const u of urls) if (!READY.has(u) && !INFLIGHT.has(u)) void apiReady(u).catch(() => {}); }
/** При входе и выходе память очищается: ответы принадлежат учётке. */
export function clearReady(): void { generation++; READY.clear(); INFLIGHT.clear(); FRESH.clear(); NO_SNAP.clear(); owner = null; purgeSnaps(); dropEarly(); }

export interface User { id: string; nickname: string; displayName: string | null; email: string | null; emailVerified: boolean; locale: string; platformRole: "USER" | "SUPERADMIN"; /** К учётке привязан вход через Google. */ googleLinked?: boolean; /** Аватарка: код картинки из набора игры (решение владельца 14.11). */ avatarId?: string | null }
/** Какие способы входа включены на сервере (GET /api/auth/providers). */
export interface ProvidersDto { google: boolean }
export interface GameSummary { id: string; name: string; status: string; teamCount: number; mapSeed: number | null; createdAt: string; createdById?: string }
export interface MapHexDto { q: number; r: number; terrain?: string; rotation?: number; lit?: boolean; island?: "OT" | "NT"; /** Гекс тумана у разведанного перекрёстка: местность известна и видна в раздвинутом тумане (озеро тут рисуется картинкой, а не живой водой). */ peek?: boolean }
export interface MapNodeDto { key: string; corner: "N" | "S"; q: number; r: number; kind: "EMPTY" | "CITY" | "START"; bookCode: string | null; cityType: string | null; teamIndex: number | null; island?: "OT" | "NT"; coastal?: boolean; /** Когда команда открыла узел (только в карте команды; для ползунка истории). */ revealedAt?: string | null }
export interface MapEdgeDto { aKey: string; bKey: string }

export type TeamRole = "CAPTAIN" | "DEPUTY" | "MEMBER";
export type GameRole = "NONE" | "SCOUT" | "PROPHET" | "AMBASSADOR" | "CHRONICLER" | "HELMSMAN" | "WARRIOR";
export interface MemberDto { role: TeamRole; gameRole: GameRole; /** В выбывшей команде: за какую команду участник теперь играет (вступил по приглашению, 10.11). */ playsFor?: string | null; pendingRole?: GameRole | null; /** Когда капитан сможет снова сменить роль этому участнику (null — хоть сейчас). */ roleChangeAvailableAt?: string | null; /** Администратор закрыл взятие дел до этой даты (решение владельца 21.10); null — открыто. */ deedsFrozenUntil?: string | null; /** Причина заморозки (только администратору). */ deedsFrozenReason?: string | null; joinedAt: string; user: { id: string; nickname: string; displayName: string | null; avatarId?: string | null }; /** Лимит дел в сутки этого участника (null — лимита нет): взято за сутки и когда можно взять следующее. Видит вся команда. */ deedLimit?: { max: number; taken: number; nextAt: number | null } | null; /** Дела, которые участник сейчас держит (взятые, на проверке, возвращённые); видят администратор и вся команда. */ activeDeeds?: Array<{ id: string; title: string; status: string; takenAt: string | null; submittedAt: string | null }> }
export interface TeamDto { id: string; index: number; name: string; color: string; /** Аватарка команды (ставит капитан). */ avatarId?: string | null; startNodeKey: string | null; status?: string; members: MemberDto[]; /** Тёсаные камни Каменоломни. */ stones?: number; /** Блоки для стен из груза корабля (04.11). */ cargoBlocks?: number }
export interface MyTeamDto { role: TeamRole; gameRole: GameRole; team: { id: string; name: string; color: string; avatarId?: string | null }; game: { id: string; name: string; status: string } }

/** Значок роли (общий для состава команды и блока «Команды» администратора). */
export const GAME_ROLE_ICON: Record<GameRole, string> = { NONE: "user", SCOUT: "telescope", PROPHET: "sparkle", AMBASSADOR: "handshake", CHRONICLER: "edit", HELMSMAN: "ship", WARRIOR: "sword" };
export const GAME_ROLE_LABEL: Record<GameRole, string> = { get NONE() { return t("Без роли"); }, get SCOUT() { return t("Разведчик"); }, get PROPHET() { return t("Пророк"); }, get AMBASSADOR() { return t("Посол"); }, get CHRONICLER() { return t("Летописец"); }, get HELMSMAN() { return t("Кормчий"); }, get WARRIOR() { return t("Воин"); } };
export const TEAM_ROLE_LABEL: Record<TeamRole, string> = { get CAPTAIN() { return t("капитан"); }, get DEPUTY() { return t("заместитель"); }, get MEMBER() { return t("участник"); } };

export type EdgeTaskStatus = "OPEN" | "TAKEN" | "SUBMITTED" | "APPROVED" | "REJECTED";
export interface DeedLite { id: string; title: string; description: string; direction: string; proofType: "REPORT" | "PHOTO_LINK" | "VIDEO_LINK" | "AUDIO_LINK" | "WITNESS"; /** Тайное дело: ссылки и описание сдачи видит только тот, кто взял, и администратор. */ secret?: boolean; /** Можно сделать издалека. */ remote?: boolean }
export interface EdgeTaskDto { id: string; fromKey: string; toKey: string; deedId: string; status: EdgeTaskStatus; takenById: string | null; /** Человек из списка дела — кому звонить (решение владельца 21.10). */ person?: { id: string; name: string } | null; links: string[]; note: string; adminComment: string; submittedAt: string | null; /** Когда администратор решил (одобрил или вернул). */ decidedAt?: string | null; deed: DeedLite; /** Кто участвовал в деле группой. */ participants?: string[]; /** Морская сторона из порта; landing — одобрено, капитан выбирает место высадки из candidates. */ sea?: boolean; landing?: boolean; candidates?: string[]; /** Сторона вымощена камнем Каменоломни. */ paved?: boolean; /** Приоритет капитана (решение владельца 14.11): когда и кто (капитан или заместитель) отметил дело приоритетным; свиток на карте горит. */ priorityAt?: string | null; priorityById?: string | null; /** Поручение (решение владельца 14.11): кому капитан или заместитель поручил свободное дело, кто поручил и до какого времени держится бронь (сутки). Пусто — поручения нет или оно истекло. */ assignedToId?: string | null; assignedById?: string | null; assignedUntil?: string | null }
/** Кому поручено дело, если поручение действует: дело свободно и бронь ещё не истекла; иначе null. */
export const deedAssignee = (tk: { status: EdgeTaskStatus; assignedToId?: string | null; assignedUntil?: string | null }, now = Date.now()): string | null => (tk.status === "OPEN" && tk.assignedToId && tk.assignedUntil && Date.parse(tk.assignedUntil) > now ? tk.assignedToId : null);
/** Дело отмечено капитаном как приоритетное и ещё не принято. */
export const deedPriority = (tk: { priorityAt?: string | null; status: EdgeTaskStatus; paved?: boolean }): boolean => Boolean(tk.priorityAt) && tk.status !== "APPROVED" && !tk.paved;
export interface MapCityDto { nodeKey: string; hasContent: boolean; total: number; /** Городская стена (решение владельца 01.11): есть ли; толщину знают только хранители. */ wall?: boolean; owner: { index: number; name: string; color: string; avatarId?: string | null } | null; orderSolved: boolean; done: number; captured: boolean; /** Когда команда взяла город (для ползунка истории). */ capturedAt?: string | null; /** Когда город взят нынешним владельцем, любой командой: салют в день взятия (решение владельца 24.10). */ takenAt?: string | null; /** Победа владельца города над другой командой (решение владельца 08.11): салют над всеми его городами до конца того дня. */ triumphAt?: string | null; /** Столица владельца города — своя или чужая (решение владельца 03.11: знак столицы виден на открытых городах). */ isCapital: boolean; battle: "ATTACK" | "DEFENSE" | null; ruined: boolean; blocked: boolean; passage: string | null }
/** Метка команды: q, r — гекс; qf, rf — точное место нажатия дробными координатами; by — кто поставил. */
export interface MapMarkDto { id: string; q: number; r: number; qf: number; rf: number; note: string; /** «Убрать, когда здесь откроются облака» (решение владельца 11.11): метка в тумане исчезнет сама, когда её гекс откроется. */ dropOnReveal?: boolean; by: { id: string; name: string }; /** Когда поставлена (видно по нажатию: команде и администратору «глазами команды»). */ createdAt?: string }
/** Отчёт о визите к адресату конверта: в тот же день, не меньше половины команды, фото ссылкой; иначе город свободен. */
export type VisitStatus = "PENDING" | "SUBMITTED" | "APPROVED" | "REJECTED" | "EXPIRED";
export interface VisitDto { id: string; nodeKey: string; bookCode: string; status: VisitStatus; dueAt: string; members: string[]; text: string; links: string[]; adminComment: string; submittedAt: string | null; decidedAt: string | null; createdAt: string; people: Array<{ id: string; name: string }>; need: number }
/** Победа над последней столицей (решение владельца 26.11): трое суток празднования; салют по всей карте (`VictoryFireworksLayer`). `at` — момент победы, `until` — конец празднования. */
export interface VictoryDto { teamId: string; at: string; until: string }
export interface MyMapDto { /** Победа над последней столицей: пока идёт празднование, на карте бьёт салют (см. `VictoryDto`); иначе null. */ victory?: VictoryDto | null;  status: string; /** К нашему городу подошла чужая команда (решение владельца 07.11, вместо шатров): пункты «Внимание», три дня, прочитанное у каждого своё. */ arrivals?: Array<{ id: string; nodeKey: string; bookCode: string; book: string; sea: boolean; at: string; team: { id: string; name: string; color: string; avatarId?: string | null } }>; /** Прочитанные мной пункты «Внимание» о кораблях (решение владельца 07.11): id кораблей. */ seenWrecks?: string[]; /** Запросы прохода, убранные мной из «Внимания» кнопкой «Очистить всё» (решение владельца 16.11): прячутся, пока я не вправе на них отвечать. */ seenPassages?: string[]; /** Новые дела Каменоломни (решение владельца 06.11): пункты «Внимание», пока команда не сдала и три дня после появления. */ quarryNew?: Array<{ id: string; title: string; createdAt: string }>; /** Возвращённые администратором блоки стены участника (решение владельца 04.11): пункты «Внимание», пока блок не сдан заново. */ returnedBlocks?: Array<{ id: string; nodeKey: string; bookCode: string; ref: string; comment: string; at: string }>; /** Версия карты команды на сервере: изменения приходят разницей от неё (решение владельца 24.10). */ rev?: number; /** Открытые отчёты о визитах команды. */ visits?: Array<{ id: string; nodeKey: string; bookCode: string; status: VisitStatus; dueAt: string }>; /** Администратор закрыл мне взятие дел до этой даты. */ deedsFrozenUntil?: string | null; deedsFrozenReason?: string | null; /** Начало игры — левый край ползунка истории (решение владельца 05.10). */ startedAt?: string | null; daytime?: DaytimeDto; team: { id: string; name: string; color: string; avatarId?: string | null; startNodeKey?: string | null; /** Тёсаные камни Каменоломни (решение владельца 04.10). */ stones?: number; /** Блоки для стен из груза разбитого корабля (решение владельца 04.11). */ cargoBlocks?: number }; hexes: MapHexDto[]; revealed: MapNodeDto[]; edges: MapEdgeDto[]; tasks: EdgeTaskDto[]; cities: MapCityDto[]; /** Разведанные перекрёстки, до которых команда ещё не дошла (решение владельца 14.11): место остаётся открытым; у города — книга и вид. */ peeked: Array<{ key: string; kind: string; bookCode?: string | null; cityType?: string | null }>; /** Край тумана: ещё не открытые углы освещённых гексов (решение владельца 02.10) — точки, которые разведчик может разведать. */ frontier?: string[]; /** Метки команды на гексах: видит вся команда (решение владельца 22.09). */ marks?: MapMarkDto[]; /** Разбитые бурей корабли (решение владельца 04.11). */ wrecks?: WreckDto[]; /** Чужие пройденные стороны там, где открыт туман. */ foreign?: Array<{ aKey: string; bKey: string; /** Морская сторона (высадка). */ sea?: boolean; teamIndex: number; name?: string; color: string }>; /** Только в ответе администратору («глазами команды»): участники, чтобы подписать, кто взял дело. */ members?: Array<{ id: string; nickname: string; displayName: string | null }>; /** Суточный полёт клина птиц к ближайшему неоткрытому городу команды: узел и момент (мс сервера), раз в сутки в своё случайное время. */ dailyBird?: DailyBirdDto | null; /** Для живности: семя мира и часы сервера (мс). */ gameId?: string; now?: number; /** Лимит дел в сутки для текущего участника (null — лимита нет): взято за последние 24 часа и когда освободится место. */ deedLimit?: { max: number; taken: number; nextAt: number | null } | null }
/** Полёт клина: момент всегда, узел города — только в окне полёта (сервер отдаёт его за минуту до старта и пять минут после). */
export interface DailyBirdDto { key?: string; at: number }
/**
 * Разбитый бурей корабль (решение владельца 04.11): срочное задание на карте, одно на все команды. Груз — камни или
 * блоки для стен, что выпадет — узнают после проверки. `mine` — сдача своей команды; `sunkAt` — корабль затонул (дело
 * удалено, флажок снят), две минуты тонет и исчезает; одобренной команде отдаётся ещё две минуты с `mine.decidedAt` на уход.
 */
export interface WreckDto { id: string; deedId: string | null; title: string; description: string; proofType: DeedLite["proofType"]; model: number; q: number; r: number; seed: number; cargo: { stones: number; blocks: number }; /** Взято, сдано, принято, возвращено; `userId` — кто взял или сдал (решение владельца 05.11: «Взял: имя», как у дела). */ mine: null | { status: "TAKEN" | "SUBMITTED" | "APPROVED" | "REJECTED"; userId?: string; takenAt?: string | null; submittedAt: string; adminComment: string; cargo: "STONES" | "BLOCKS" | null; amount: number | null; decidedAt: string | null }; doneTeams: number; sunkAt: string | null; /** Срок затопления и появление корабля (решение владельца 05.11): таймер и уровень воды в листе. */ sinkAt?: string | null; appearedAt?: string }
/** Время суток игры (решение владельца 03.10): фаза правил, пояс и часы сервера. */
export interface DaytimeDto { phase: "morning" | "day" | "evening" | "night"; timeZone: string; now: number; /** Задания города открыты (до полуночи, решение владельца 04.10). */ tasksOpen?: boolean; /** Шторм (решение владельца 24.10): идёт ли сейчас и расписание, по которому клиент переключается сам. */ storm?: { active: boolean; changesAt: number | null }; storms?: StormSlot[] }
/** Интервал шторма: день недели (0 — воскресенье), начало и конец «ЧЧ:ММ» по поясу игры. */
export interface StormSlot { weekday: number; from: string; to: string }

/** Город глазами команды: районы (сцены книги), задания без ответов, буквы шифра, состояние. */
export interface CityDistrictDto { id: string; verses: string; title: string; summary: string; index: number | null }
export type CityTaskDto =
  | { index: number; scope: string; groupDistricts: number[] | null; type: "number" | "text"; prompt: string }
  /** Заглушка (06.11): район есть, задание добавим потом. */
  | { index: number; scope: string; groupDistricts: number[] | null; type: "todo"; prompt: string }
  | { index: number; scope: string; groupDistricts: number[] | null; type: "choice"; prompt: string; options: string[] }
  | { index: number; scope: string; groupDistricts: number[] | null; type: "order"; prompt: string; items: Array<{ id: string; text: string }> }
  /** Несколько расстановок в одном задании (05.11): каждая группа перетасована отдельно; ответ — плоский список id. */
  | { index: number; scope: string; groupDistricts: number[] | null; type: "orders"; prompt: string; groups: Array<{ title: string; items: Array<{ id: string; text: string }> }> }
  | { index: number; scope: string; groupDistricts: number[] | null; type: "crossword"; prompt: string; rows: number; cols: number; words: CrosswordWordDto[] }
  /** Хиазм (решение владельца 05.11): перетасованные строки, центр, вид доски. Ответы решённых заданий (собранный хиазм, стих-подтверждение) сервер не отдаёт (05.11). */
  | { index: number; scope: string; groupDistricts: number[] | null; type: "chiasm"; prompt: string; intro: string; center: string; look: "tower" | "mirror"; n: number; items: Array<{ id: string; text: string }> };
/** Слово кроссворда без букв: номер, клетка начала, направление, длина и вопрос. Ответ — слова в порядке этого списка. */
export interface CrosswordWordDto { n: number; row: number; col: number; dir: "across" | "down"; len: number; clue: string }
/** Растущая пауза задания после неверных ответов: сколько ошибок подряд и до какого момента ответ не принимается. */
export interface TaskLockDto { index: number; wrong: number; lockedUntil: number | null }
/** Обращение команды в поддержку по городу: открытое или закрытое с ответом (две недели). */
export interface SupportItemDto { id: string; taskIndex: number | null; createdAt: number; status: "OPEN" | "CLOSED"; reply: string | null }
export interface MyCityDto {
  daytime?: DaytimeDto;
  /** Часы сервера (мс): паузы отмычки и печати считаются по ним, чтобы сбитые часы телефона не открывали кнопку раньше времени (05.11). */
  now?: number;
  /** Городская стена: хранителям — толщина; чужим — снимок разведчика (02.11): разведано ли, есть ли, когда, можно ли разведать. */
  wall?: { exists?: boolean; verses?: number; blocks?: number; pending?: number; scouted?: boolean; scoutedAt?: string; canScout?: boolean; nextScoutAt?: string | null } | null;
  node: { key: string; bookCode: string; cityType: string | null; ruined: boolean };
  /** Другие команды, дошедшие до этого города: по дате прихода (решение владельца 12.10). */
  visitors?: Array<{ id: string; index: number; name: string; color: string; avatarId?: string | null; at: string | null; sea: boolean }>;
  /** Адресат конверта: только когда все задания решены. */
  recipient?: { label: string; kind: "FAMILY" | "WIDOW" | "ELDER" | "OTHER" } | null;
  /** Отчёт о визите к адресату (решение владельца 22.10): открытый или решённый за последние сутки. */
  visit?: VisitDto | null;
  /** Владелец города; isCapital — его ли это столица (решение владельца 03.11). */ owner: { id: string; index: number; name: string; color: string; avatarId?: string | null; isCapital?: boolean } | null;
  team: { capitalMovedAt: string | null; gameRole: GameRole; role: TeamRole };
  content: { title: string; translation: string; codeRule: string; /** Замок порядка: кольца или круглый город спиралью (06.11). */ plan?: "rings" | "spiral"; districts: CityDistrictDto[]; tasks: CityTaskDto[]; fragments: Array<string | null> } | null;
  state: { orderSolved: boolean; orderAttempts: number; doneTasks: number[]; capturedAt: string | null; isCapital: boolean; secondCapital: boolean; hintTasks: number[]; /** Свеча пророка: когда подсказка снова доступна (0 — сейчас); не пророку null. */ hintAvailableAt: number | null; keyLockedUntil: number | null; keyWrong: number; /** Ключ после половины команды (решение владельца 05.10): сколько участников решали задания этого города, сколько в команде и сколько нужно для ключа. */ solvers?: number; members?: number; needSolvers?: number; /** Сколько заданий города участник должен решить сам, чтобы считаться; и какие решил я. */ needTasks?: number; mySolved?: number[]; pauseSteps: number[]; locks: TaskLockDto[]; /** Отмычка замка районов (решение владельца 05.11): та же пауза, что у заданий. */ orderLock?: TaskLockDto | null; support: SupportItemDto[]; /** Черновики расстановки (общие для команды): районов и заданий «по порядку» по номеру задания. */ orderDraft: string[]; taskDrafts: Record<string, string[]> };
}
/** Город глазами админа: контент с ответами, ключ конверта, прогресс команд. */
export interface AdminCityTask { scope: string; type: "number" | "text" | "todo" | "choice" | "order" | "orders" | "crossword" | "chiasm"; prompt: string; answer?: number; answers?: string[]; options?: string[]; correct?: number; items?: string[]; groups?: Array<{ title: string; items: string[] }>; words?: Array<{ clue: string; answer?: string; len?: number }>; intro?: string; center?: string; pairs?: Array<[string, string]> }
export interface AdminCityDto {
  node: { key: string; bookCode: string; cityType: string | null; cityKey: string | null; cityCode: string | null };
  /** Адресат конверта этого города (семья, вдова, старица) или null, если список адресатов не ведётся. */
  recipient?: { label: string; kind: "FAMILY" | "WIDOW" | "ELDER" | "OTHER" } | null;
  /** Защита города (только у взятого кем-то города): уровень, режим суммы, закрепление. */
  defense?: { level: number; sumMode: boolean; lockedUntil: string | null; /** Городская стена хранителей (01.11): толщина. */ wall?: { verses: number; blocks: number } | null } | null;
  content: { title: string; translation: string; codeRule: string; districts: Array<{ verses: string; title: string; summary: string }>; tasks: AdminCityTask[] } | null;
  teams: Array<{ id: string; index: number; name: string; color: string; avatarId?: string | null; orderSolved: boolean; orderAttempts: number; doneTasks: number[]; answerAttempts: number; capturedAt: string | null; isCapital: boolean; /** Минимальная ставка этой команды для вызова (null — вызов невозможен: нет владельца, сама владеет или город закреплён). */ minBid?: number | null; penalty?: number; /** Участники команды и сколько заданий этого города каждый решил сам. */ members: Array<{ id: string; name: string; solved: number }> }>;
  /** Ответы видит только администратор платформы; администратору игры приходят задания без ответов. */
  answersHidden?: boolean;
}
export const PROOF_LABEL: Record<DeedLite["proofType"], string> = { get REPORT() { return t("отчёт"); }, get PHOTO_LINK() { return t("фото"); }, get VIDEO_LINK() { return t("видео"); }, get AUDIO_LINK() { return t("аудио"); }, get WITNESS() { return t("свидетель"); } };
/** Осада делами (город с максимумом защиты). */
export interface SiegeDto { id: string; status: "ACTIVE" | "WON" | "REPELLED" | "CANCELLED"; startedAt: string; endsAt: string; attackerPoints: number; defenderPoints: number; attacker: { id: string; name: string; color: string; avatarId?: string | null } | null; defender: { id: string; name: string; color: string; avatarId?: string | null } | null; mine: "ATTACK" | "DEFENSE" }
export interface SiegeInfoDto { available: boolean; canDeclare: boolean; reason: string | null; days: number; deedPoints: number; list: SiegeDto[] }
export const TASK_STATUS_LABEL: Record<EdgeTaskStatus, string> = { get OPEN() { return t("свободно"); }, get TAKEN() { return t("в работе"); }, get SUBMITTED() { return t("на проверке"); }, get APPROVED() { return t("принято"); }, get REJECTED() { return t("возвращено"); } };

/** Журнал событий (этап 4 решений 18.09): лента, новости, «Моё служение», мир, доска активности, «Книга сезона». */
export type JournalKind = "deed_submitted" | "deed_approved" | "deed_returned" | "deed_assigned" | "deed_assign_declined" | "order_solved" | "task_solved" | "city_captured" | "ruins_taken" | "treasure" | "trial_declared" | "trial_queued" | "trial_started" | "trial_defense" | "trial_repelled" | "trial_won" | "trial_burnt" | "trial_cancelled" | "trial_peace" | "siege_peace" | "trade_proposed" | "trade_countered" | "trade_done" | "trade_cancelled" | "siege_declared" | "siege_won" | "siege_repelled" | "passage_granted" | "passage_denied" | "sea_landed" | "penalty" | "role_changed" | "capital_moved" | "quarry_submitted" | "quarry_approved" | "quarry_returned" | "paved" | "peace_offered" | "peace_made" | "peace_declined" | "peace_broken" | "peace_ended" | "peace_violated" | "ally_requested" | "ally_joined" | "ally_declined" | "visit_submitted" | "visit_approved" | "visit_rejected" | "visit_expired" | "chronicle" | "game_finished" | "wreck_appeared" | "wreck_submitted" | "wreck_rewarded" | "wreck_returned" | "wreck_sunk" | "wall_cargo_laid"
  // Полнота летописи (решение владельца 01.11): события, которые раньше шли только уведомлениями.
  | "trial_submitted" | "answer_submitted" | "trial_approved" | "trial_entry_returned" | "trial_dropped" | "defense_doubled" | "city_fatigue" | "city_locked" | "city_approached"
  | "passage_requested" | "passage_given" | "passage_refused" | "passage_expired" | "trade_rejected" | "support_answered" | "ship_ready" | "deed_released"
  | "deeds_frozen" | "deeds_unfrozen" | "member_left" | "member_joined" | "member_moved" | "member_rejoined"
  | "wall_block_submitted" | "wall_block_approved" | "wall_block_returned" | "wall_applied" | "wall_scouted" | "wall_repair_submitted" | "wall_block_repaired";
export interface FeedItemDto { id: string; kind: JournalKind; vars: Record<string, string | number>; text: string; everyone: boolean; mine?: boolean; /** Личная запись (решение владельца 01.11): видна только этому участнику. */ personal?: boolean; at: number; /** Дело, к которому относится запись: администратору — отчёт, участнику — лист дела своей команды (25.10). */ taskId?: string | null }
/** Сдача дела для администратора: кто взял и участвовал, ссылки, текст, решение. */
export interface AdminTaskDto { id: string; fromKey: string; toKey: string; status: EdgeTaskStatus; sea: boolean; team: { id: string; name: string; color: string; avatarId?: string | null }; deed: DeedLite; person?: { id: string; name: string } | null; takenBy: { id: string; name: string } | null; participants: Array<{ id: string; name: string }>; links: string[]; note: string; takenAt: string | null; submittedAt: string | null; decidedAt: string | null; decidedBy: string | null; adminComment: string; createdAt: string }
export interface ServiceStatsDto { deeds: number; deedsPending: number; tasks: number; orders: number; cities: number; verses: number; trips: number; lastActiveAt: number | null }
/** Общий топ участников (всем игрокам): место, имя, команда и числа служения. */
export interface TopRowDto { rank: number; userId: string; teamId: string; name: string; team: string; color: string; avatarId?: string | null; userAvatarId?: string | null; deeds: number; tasks: number; cities: number; verses: number; trips: number }
export interface TopDto { rows: TopRowDto[]; me: TopRowDto | null; total: number }
export interface ActivityRowDto extends ServiceStatsDto { userId: string; teamId: string; nickname: string; displayName: string | null; team: string; color: string; avatarId?: string | null; userAvatarId?: string | null; role: TeamRole; gameRole: GameRole }
export interface PeaceTeamDto { team: { id: string; name: string; color: string; avatarId?: string | null; status: string }; state: "none" | "peace" | "offered" | "incoming"; peaceId: string | null; since: string | null; /** Срок мира в днях (решение владельца 22.10): 0 — до конца игры, null — старый мир без срока. */ days?: number | null; /** Когда срочный мир кончится. */ until?: string | null; /** Можно ли расторгнуть (только старый мир без срока). */ breakable?: boolean }
export interface SeasonBookDto {
  game: { name: string; startedAt: string | null; finishedAt: string | null; winnerTeamId: string | null; status: string };
  standings: StandingRow[];
  teams: Array<{ id: string; name: string; color: string; avatarId?: string | null; status: string; members: Array<ServiceStatsDto & { userId: string; name: string; role: TeamRole; gameRole: GameRole }>; cities: Array<{ nodeKey: string; book: string; capturedAt: string | null; firstCapturedAt: string | null; isCapital: boolean }>; deeds: Array<{ title: string; direction: string; decidedAt: string | null; by: string[] }> }>;
  events: Array<{ id: string; kind: JournalKind; vars: Record<string, string | number>; text: string; at: string }>;
}

/** Битва за город. Записи чужой стороны команде не видны. */
export type BattleStatus = "QUEUED" | "ATTACK" | "DEFENSE" | "WON" | "REPELLED" | "EXPIRED" | "CANCELLED";
export interface BattleEntryDto { id: string; side: "ATTACK" | "DEFENSE"; userId: string; nickname: string; ref: string; start: number; end: number; verses: number; weight?: number; links: string[]; note: string; status: "SUBMITTED" | "APPROVED" | "REJECTED"; adminComment: string; carried?: boolean; createdAt: string }
export interface PassageDto { ref: string; start: number; end: number; verses: Array<{ idx: number; ref: string; text: string | null }> | null }
/** Часы стороны испытания (решение владельца 03.11): сколько натикало к моменту `at`; пока `running`, клиент дотикивает сам. `limit` — сколько всего отпущено хранителям (T); `why` — отчего часы стоят. */
export interface ClockDto { ms: number; running: boolean; at: string; limit: number | null; why: "review" | "night" | "storm" | "over" | null }
export interface BattleDto {
  id: string; nodeKey: string; bookCode: string; bookName: string; status: BattleStatus; sumMode: boolean; bid: number; defenseBid: number | null;
  attacker: { id: string; index: number; name: string; color: string; avatarId?: string | null }; defender: { id: string; index: number; name: string; color: string; avatarId?: string | null };
  mySide: "ATTACK" | "DEFENSE" | null; passage: PassageDto | null; defensePassage: PassageDto | null;
  declaredAt: string; startedAt: string | null; attackDeadline: string | null; attackDoneAt: string | null; attackApprovedAt: string | null; /** Капитан претендентов нажал «Атаковать» (решение владельца 01.11): хранители узнали о вызове, идёт время ответа. */ attackLaunchedAt: string | null;
  defenseDeadline: string | null; defenseDoneAt: string | null; resolvedAt: string | null;
  /** Нарушение мира (решение владельца 22.10): вызов при мире; при трёх и более командах хранители зовут союзника, при двух — защита вдвое. */
  violation?: boolean; defenseFactor?: number; /** Нужно хранителям в зачтённых стихах (ставка, в пределах предела ответа). */ defenseNeed?: number; /** Настоящие стихи хранителей и сколько настоящих нужно: при защите ×2 defenseSum и defenseApproved — зачтённые (настоящие × 2), решение владельца 29.11. */ defenseLearned?: number; defenseLearnedApproved?: number; defenseNeedReal?: number; /** Штраф за отмену вызова (решение владельца 03.11): на сколько растёт минимальная ставка претендентов на этот город. */ cancelPenalty?: number; allies?: Array<{ id: string; status: "PROPOSED" | "ACTIVE"; team: { id: string; index: number; name: string; color: string; avatarId?: string | null } }>; allyCandidates?: Array<{ id: string; index: number; name: string; color: string; avatarId?: string | null }>; myAlliance?: { id: string; status: "PROPOSED" | "ACTIVE" } | null;
  attackSum: number; attackApproved: number; defenseSum: number; defenseApproved: number; entries: BattleEntryDto[]; myVerses: number[]; /** Стихи, уже принятые у меня в прошлых испытаниях этой книги: второй раз не сдаются. */ learnedVerses?: number[]; bookTotal: number | null;
  /** Часы вызова (претендентам и администратору) и ответа (хранителям и администратору), 03.11. */
  attackClock?: ClockDto | null; defenseClock?: ClockDto | null;
  /** Стена хранителей в этом городе во время ответа (решение владельца 06.11): только своей стороне, чтобы видеть заранее, хватит ли её. */
  wall?: { verses: number; blocks: number } | null;
}
export interface BookTextDto { code: string; name: string; verseCounts: number[]; chapters: string[][] | null; total: number }
/** Карта книги (02.11): по участнику своей команды — стихи, сданные раньше (второй раз не считаются), отмеченные в испытании, и план заучивания. */
export interface BookMapDto { book: { code: string; name: string; verseCounts: number[]; total: number }; need: number | null; /** Уже есть у стороны в этом испытании (отмечено и зачтено, воин вдвое; у хранителей при защите ×2 — ещё вдвое). */ have: number | null; /** Во сколько раз считаются стихи хранителей (2 — мир нарушен в игре из двух команд); у старых ответов нет. */ factor?: number; passage: { start: number; end: number } | null; /** Капитан: может отмечать, кто учит стих. */ canPlan: boolean; members: Array<{ userId: string; name: string; role: string | null; captain: boolean; learned: number[]; marked: number[] }>; plan: Array<{ idx: number; userId: string }> }
/** Городская стена своего города (решение владельца 01.11): толщина, кладка и какие блоки участник может сдать. */
export type WallBrickState = "free" | "learned" | "submitted" | "approved" | "used" | "cracked";
/** Кирпич книги в листе сдачи; надломленный (02.11): сколько стихов не хватает и какие это стихи. */
export interface WallBrickDto { k: number; start: number; end: number; ref: string; state: WallBrickState; missing?: number; repairRef?: string | null; /** Закрыт, потому что стихи блока участник сдавал в другой команде — стеной или в испытании (решение владельца 17.11). */ elsewhere?: boolean; /** Кто из команды может взять блок и кому он поручён (02.11). */ takers: string[]; planned: string[] }
export interface WallBlockDto { id: string; k: number; ref: string; verses: number; weight: number; userId: string; nickname: string; status: "SUBMITTED" | "APPROVED" | "REJECTED"; /** Лёг в ответ и сгорел (02.11): в кладке не считается. */ used: boolean; usedAt: string | null; /** Отколото в ответ (02.11): блок надломлен, пока не починен. */ missing: number; repairPending: boolean; adminComment: string; links: string[]; createdAt: string; mine: boolean; /** Блок из груза разбитого корабля (04.11): без стихов, командный. */ cargo?: boolean; /** Перешёл с городом при обмене (09.11): положен прежними хранителями, имени нет. */ gifted?: boolean }
export interface WallDto { mine: boolean; bookCode: string; canPlan: boolean; /** Сдача за хранителя (решение владельца 05.11): кто я и можно ли сдавать за другого (капитан, заместитель, летописец). */ me?: string; canSubmitFor?: boolean; members: Array<{ userId: string; name: string; role?: string | null }>; blockVerses: number; total: number; verses: number; blockCount: number; pending: number; canBuild: boolean; why: string | null; bricks: WallBrickDto[]; blocks: WallBlockDto[]; returned: Array<{ id: string; ref: string; repair?: boolean; adminComment: string; decidedAt: string | null }>; /** Блоки из груза корабля у команды и можно ли положить один (капитан, заместитель, летописец, мирное время). */ cargoBlocks?: number; canCargo?: boolean }
/** Блок стены для проверки администратором. */
export interface AdminWallBlockDto { id: string; nodeKey: string; bookCode: string; bookName: string; team: { id: string; name: string; color: string; avatarId?: string | null }; nickname: string; ref: string; verses: number; weight: number; /** Починка надломленного блока (02.11). */ repair?: boolean; missing?: number; links: string[]; note: string; status: "SUBMITTED" | "APPROVED" | "REJECTED"; usedAt: string | null; adminComment: string; createdAt: string; decidedAt: string | null }
/** Окно отправки вызова по местному времени игры (решение владельца 02.10); на ответ хранителей не распространяется. */
export interface WarDto { /** Мир с хранителями: вызов возможен, но нарушит его (решение владельца 22.10). */ peace?: { until: string | null; /** Срок мира в днях: null и 0 — мир без срока или до конца игры (защиту не удваивает, решение владельца 29.11). */ days?: number | null; /** Во сколько раз вырастет защита города при нарушении мира: 2 — мир на срок в игре из двух команд. */ defenseFactor?: number; /** Хранители смогут позвать другую команду (в игре три команды и больше). */ allyCall?: boolean } | null; defenseLevel: number; sumMode: boolean; locked: boolean; lockedUntil?: string | null; maxed?: boolean; siege?: SiegeInfoDto; bookVerses: number | null; penalty: number; minBid: number; /** Городская стена (решение владельца 31.10): ставка не выше того, что хранители могут ответить (участники × стихи книги). */ maxBid?: number | null; ownerMembers?: number | null; attackDays?: number; burnPenalty?: number; /** Штраф за отмену вызова (решение владельца 03.11): на сколько растёт минимальная ставка. */ cancelPenalty?: number; canDeclare: boolean; reason: string | null; owner: { id: string; name: string; color: string; avatarId?: string | null } | null; queue: number; battles: BattleDto[]; daytime?: DaytimeDto }
export const BATTLE_STATUS_LABEL: Record<BattleStatus, string> = { get QUEUED() { return t("в очереди"); }, get ATTACK() { return t("вызов"); }, get DEFENSE() { return t("ответ"); }, get WON() { return t("город перешёл"); }, get REPELLED() { return t("город устоял"); }, get EXPIRED() { return t("вызов не завершён"); }, get CANCELLED() { return t("отменено"); } };

/** Итоги игры: положение команд и победитель. */
export interface CityOnPath { nodeKey: string; bookCode: string; name: string; current: boolean; isCapital: boolean; at: string }
export interface StandingRow { teamId: string; name: string; color: string; avatarId?: string | null; index: number; status: string; /** Численность команды. */ members?: number; cities: number; capitals: number; citiesOnPath: CityOnPath[]; deedsApproved: number; nodesRevealed: number; battlesWon: number; battlesLost: number; battlesRepelled: number }
export interface StandingsDto { /** Победа над последней столицей и срок празднования (решение владельца 26.11). */ victory?: VictoryDto | null; status: string; finishedAt: string | null; winnerTeamId: string | null; finishReason: string | null; endsAt: string | null; standings: StandingRow[]; leaderTeamId: string | null }

/** Дипломатия: запрос прохода через чужой город. */
/** Обмен городами между послами (решение владельца 04.10). */
export interface TradeCityDto { nodeKey: string; bookCode: string; bookName: string; words: number }
/** Стена города в сделке (09.11): `pass` — переходит с городом (видна обеим сторонам), иначе видна только хозяину и сгорит при обмене. */
export interface TradeWallDto { pass: boolean; blocks: number; verses: number }
export interface TradeDto { id: string; status: "OPEN" | "COUNTERED" | "DONE" | "CANCELLED"; from: { id: string; name: string; color: string; avatarId?: string | null }; to: { id: string; name: string; color: string; avatarId?: string | null }; mine: boolean; message: string; offer: TradeCityDto; counter: TradeCityDto | null; offerWall?: TradeWallDto | null; counterWall?: TradeWallDto | null; declined: TradeCityDto[]; createdAt: string; updatedAt: string; closedAt: string | null; closedByMe: boolean }
export interface TradesDto { canTrade: boolean; teams: Array<{ id: string; name: string; color: string; avatarId?: string | null }>; myCities: Array<TradeCityDto & { capital: boolean; reason: string | null; /** Стена своего города (09.11): блоки, стихи, на проверке. */ wall?: { blocks: number; verses: number; pending: number } }>; trades: TradeDto[] }
export type PassageStatus = "PENDING" | "APPROVED" | "DECLINED" | "EXPIRED" | "REVOKED";
export interface PassageDto { id: string; nodeKey: string; bookName: string; message: string; answer: string; status: PassageStatus; createdAt: string; expiresAt: string; decidedAt: string | null; requester: { id: string; name: string; color: string; avatarId?: string | null }; owner: { id: string; name: string; color: string; avatarId?: string | null } }
export const PASSAGE_LABEL: Record<PassageStatus, string> = { get PENDING() { return t("ждём ответа"); }, get APPROVED() { return t("разрешён"); }, get DECLINED() { return t("отказано"); }, get EXPIRED() { return t("без ответа"); }, get REVOKED() { return t("сброшен: город сменил владельца"); } };

/** Каменоломня (решение владельца 04.10): общие дела команды, сдачи и камни. */
export interface QuarryWorkDto { id: string; deedId: string; title: string; status: "SUBMITTED" | "APPROVED" | "REJECTED"; stones: number; by: string; /** Кто был (решение владельца 07.10): им дело идёт в зачёт. */ participants: string[]; links: string[]; note: string; submittedAt: string; decidedAt: string | null; adminComment: string }
export interface QuarryDto { stones: number; /** Команда дошла до прибрежного города (решение владельца 04.11): до этого Каменоломню видно, но сдавать нельзя. */ coastReached?: boolean; canWork: boolean; members: Array<{ id: string; name: string }>; deeds: Array<{ id: string; title: string; description: string; direction: string; proofType: string; stones: number; /** Доля состава, которая должна присутствовать; null — не проверяется. */ quorumPct: number | null }>; works: QuarryWorkDto[] }

/** Награды (решение владельца 29.10): полученное по кодам каталога @lotw/domain. */
export interface AwardGrantDto { code: string; count: number; at: string; last: string }
export interface StreakDto { current: number; best: number; today: boolean; next: number | null; toNext: number | null; todayKey: string; /** Текущая неделя с понедельника по воскресенье; дни после todayKey — будущие. */ days: Array<{ key: string; done: boolean }> }
export interface AwardTeamRowDto { id: string; name: string; color: string; avatarId?: string | null; out: boolean; awards: AwardGrantDto[] }
export interface AwardMemberRowDto { userId: string; teamId: string; name: string; avatarId: string | null; awards: AwardGrantDto[] }
/** Сводка наград участника: свои и командные, серия, рейтинги наград команд и участников (по убыванию числа наград с повторами). */
export interface AwardsDto { userId: string; teamId: string; team: AwardGrantDto[]; mine: AwardGrantDto[]; streak: StreakDto; teams: AwardTeamRowDto[]; members: AwardMemberRowDto[] }
export interface TeamAwardsDto { team: { id: string; name: string; color: string; avatarId?: string | null }; awards: AwardGrantDto[]; /** Капитан этой команды: в профиле может поставить или заменить фото (решение владельца 04.11). */ canEdit?: boolean; /** Администратор игры: в профиле команды ссылки-приглашения капитана и участников (решение владельца 04.11). */ canInvite?: boolean; /** Проходы между моей командой и этой (решение владельца 15.11): сколько раз она просила у нас и сколько мы у неё; у своей команды — null. */ passages?: { fromThem: number; fromUs: number } | null }
export interface MemberCardDto { name: string; avatarId: string | null; team: { id: string; name: string; color: string }; role: TeamRole; gameRole: GameRole; awards: AwardGrantDto[]; streak: { current: number; best: number } }
export interface AdminAwardsDto { teams: Array<{ id: string; name: string; color: string; avatarId?: string | null; awards: AwardGrantDto[] }>; members: Array<{ userId: string; name: string; avatarId: string | null; team: { id: string; name: string; color: string; avatarId?: string | null } | null; role: TeamRole; gameRole: GameRole; streak: { current: number; best: number }; awards: AwardGrantDto[] }> }
