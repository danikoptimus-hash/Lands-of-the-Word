import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { api, ApiError, apiReady, prefetch, ready, type MapEdgeDto, type MapHexDto, type MapNodeDto, type StormSlot, type VictoryDto } from "../lib/api";
import { AdminMap, type BattleProgress, type CityProgress, type MapFocus, type TeamProgress } from "./AdminMap";
import { collectMoves, progressAt, TimelineDock } from "./Timeline";
import { useCoalesced, useGameEvents } from "../lib/useGameEvents";
import { TeamsBlock } from "./TeamsBlock";
import { DeedsBlock } from "./DeedsBlock";
import { StartBlock, type MapStats } from "./StartBlock";
import { SettingsBlock } from "./SettingsBlock";
import { QuarryBlock, SubmissionsBlock, WrecksBlock } from "./SubmissionsBlock";
import { BattlesBlock } from "./BattlesBlock";
import { WallsBlock } from "./WallsBlock";
import { VisitsBlock } from "./VisitsBlock";
import { AdminsBlock } from "./AdminsBlock";
import { FinishBlock } from "./FinishBlock";
import { JournalAdmin } from "./Journal";
import { PassagesBlock } from "./Diplomacy";
import { RecipientsBlock } from "./RecipientsBlock";
import { AdminAwards, preloadAllAwardImages } from "./Awards";
import { useMediaQuery } from "../lib/media";
import { Icon } from "../components/Icon";
import { Back } from "../components/Back";
import { Chip } from "../components/Chip";
import { Sheet } from "../components/Sheet";
import { EmptyState, ErrorState, LoadingState } from "../components/State";
import { PushToggle } from "../components/PushToggle";
import { ActionMenu } from "../components/ActionMenu";
import { useAuth } from "../lib/auth";
import { setDisplayTimeZone } from "../lib/format";
import { useUi } from "../lib/ui";
import { t } from "../lib/i18n";

interface GameDto { id: string; name: string; createdById?: string; status: string; teamCount: number; mapSeed: number | null; settings: { nodeCount?: number; cityGap?: number; mapStats?: MapStats; equidistantStarts?: boolean; maxStartDistanceDiff?: number; includeGenealogies?: boolean } }
type Tab = "overview" | "map" | "teams" | "deeds" | "review" | "analytics" | "awards" | "settings";
const TABS: Tab[] = ["overview", "map", "teams", "deeds", "review", "analytics", "awards", "settings"];
/** Аналитика игры грузится отдельным файлом: графики нужны только администратору (решение владельца 23.10). */
type Progress = { /** Победа над последней столицей (решение владельца 26.11): окно празднования, салют на карте. */ victory?: VictoryDto | null; teams: TeamProgress[]; startedAt: string | null; cities: CityProgress[]; battles: BattleProgress[] };

/**
 * Страница игры для администратора: карта во весь экран, разделы (обзор, команды, дела, проверка, настройки) —
 * кнопки сбоку (на телефоне — снизу), содержимое раздела открывается попапом над картой (решение владельца 15.09).
 * Раздел хранится в hash (#teams), чтобы переживать перезагрузку и ссылки.
 */
export function GamePage() {
  const { id = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { confirm, notify } = useUi();
  // Экран — карта во весь экран (решение владельца 15.09); раздел из hash (#teams) открывается попапом над картой.
  const tab: Tab = (TABS as string[]).includes(location.hash.slice(1)) ? (location.hash.slice(1) as Tab) : "map";
  const setTab = (next: Tab) => navigate({ hash: next === "map" ? "" : next }, { replace: true });
  const [screenEl, setScreenEl] = useState<HTMLDivElement | null>(null);
  // Панель разделов работает как у участников (решение владельца 16.11): из открытого раздела сразу переходят в другой,
  // лист при этом остаётся тем же — значит, прокрутку прежнего раздела надо сбросить, иначе новый откроется с середины.
  useEffect(() => { screenEl?.querySelector(".overlay.admin-popup .overlay-body")?.scrollTo({ top: 0 }); }, [tab, screenEl]);

  // Готовый ответ с главной (решение владельца 24.10): игра и карта рисуются сразу, свежий ответ придёт следом.
  type GameResp = { game: GameDto; hexes: MapHexDto[]; nodes: MapNodeDto[]; edges: MapEdgeDto[]; observer?: boolean };
  const first = ready<GameResp>(`/api/games/${id}`);
  const [game, setGame] = useState<GameDto | null>(first?.game ?? null);
  const [painted, setPainted] = useState(false);
  useEffect(() => { const raf = requestAnimationFrame(() => setPainted(true)); return () => cancelAnimationFrame(raf); }, []);
  /** Модуль аналитики (графики ECharts) докачивается заранее, в фоне; пока его нет — заглушка. Без React.lazy: тот даже с готовым модулем на миг показывает запасной вид. */
  const [Analytics, setAnalytics] = useState<ComponentType<{ gameId: string; version?: number }> | null>(null);
  const [hexes, setHexes] = useState<MapHexDto[]>(first?.hexes ?? []);
  const [nodes, setNodes] = useState<MapNodeDto[]>(first?.nodes ?? []);
  const [edges, setEdges] = useState<MapEdgeDto[]>(first?.edges ?? []);
  const [stats, setStats] = useState<MapStats | null>(first?.game.settings.mapStats ?? null);
  const [error, setError] = useState<string | null>(null);
  const [genError, setGenError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const [counts, setCounts] = useState({ teams: 0, deeds: 0, submissions: 0, quarry: 0, wrecks: 0, battles: 0, walls: 0, recipients: 0, visits: 0 });
  const [progress, setProgress] = useState<Progress | null>(() => ready<Progress>(`/api/games/${id}/progress`));
  /** «Посмотреть на карте» из «Проверки» и блока «Команды» (просьба владельца 10.10): закрыть раздел и показать сторону дела вблизи. */
  const [mapFocus, setMapFocus] = useState<MapFocus | null>(null);
  /** Наблюдатель (решение владельца 14.10): администратор платформы смотрит чужую игру, менять ничего не может. */
  const [observer, setObserver] = useState(false);
  const showOnMap = (f: Omit<MapFocus, "nonce">) => { setMapFocus({ ...f, nonce: Date.now() }); setTab("map"); };
  const loadProgress = useCallback(() => apiReady<Progress>(`/api/games/${id}/progress`).then(setProgress).catch(() => setProgress(null)), [id]);
  /** Ползунок времени: null — «сейчас» (живое состояние), иначе момент, на который показываем карту. */
  const [at, setAt] = useState<Date | null>(null);
  const shown = useMemo(() => (progress && at ? progressAt(progress.teams, at) : progress?.teams ?? null), [progress, at]);
  const moves = useMemo(() => (progress?.startedAt ? collectMoves(progress.teams, progress.cities, progress.startedAt) : []), [progress]);
  const shownCities = useMemo(() => (progress && at ? progress.cities.filter((c) => !c.capturedAt || Date.parse(c.capturedAt) <= at.getTime()) : progress?.cities ?? null), [progress, at]);
  const bump = () => setVersion((v) => v + 1);
  // Значки наград — в фоне при заходе (владелец 30.10): карточки участников и команд открываются без догрузки.
  useEffect(() => { if (game?.status === "ACTIVE" || game?.status === "FINISHED") preloadAllAwardImages(); }, [game?.status]);
  // Разделы открываются сразу (решение владельца 24.10): их данные запрашиваются заранее вместе со страницей, а код графиков
  // докачивается в фоне, пока администратор смотрит карту. Открытый раздел всё равно перечитывает своё и тихо обновляется.
  useEffect(() => {
    if (!game) return;
    const started = game.status !== "DRAFT";
    const review = game.status === "ACTIVE" ? [`/api/games/${id}/submissions`, `/api/games/${id}/quarry/submissions`, `/api/games/${id}/wrecks/submissions`, `/api/games/${id}/battles`, `/api/games/${id}/visits`, `/api/games/${id}/passages`] : [];
    prefetch([`/api/games/${id}/teams`, `/api/games/${id}/deeds`, ...(started ? [`/api/games/${id}/standings`, `/api/games/${id}/journal`, `/api/games/${id}/activity`, `/api/games/${id}/analytics/pace`] : []), ...review]);
    if (started && !Analytics) void import("./GameAnalytics").then((m) => setAnalytics(() => m.GameAnalytics)).catch(() => {});
  }, [id, game?.id, game?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  const load = useCallback(async () => {
    const r = await apiReady<GameResp>(`/api/games/${id}`);
    setObserver(Boolean(r.observer)); setGame(r.game); setDisplayTimeZone((r.game.settings as { rules?: { timeZone?: string } }).rules?.timeZone); setHexes(r.hexes); setNodes(r.nodes); setEdges(r.edges); setStats((s) => s ?? r.game.settings.mapStats ?? null);
    setError(null);
  }, [id]);
  // Перечитывания по событиям склеиваются (решение владельца 23.10): несколько событий за 2,5 с — одно перечитывание.
  const loadLater = useCoalesced(load), progressLater = useCoalesced(loadProgress), bumpLater = useCoalesced(bump);
  useGameEvents(id, (e) => { if (e.type === "game" || e.type === "map") loadLater(); if (e.type !== "deeds") progressLater(); bumpLater(); });

  /** Счётчики для вкладок и чек-листа: что ждёт администратора. Лёгкие запросы, обновляются с каждым событием игры. */
  const loadCounts = useCallback(async (status: string) => {
    const active = status === "ACTIVE";
    const [teams, deeds, submissions, quarry, wrecks, battles, walls, recipients, visits] = await Promise.all([
      api<{ teams: unknown[] }>(`/api/games/${id}/teams`).then((r) => r.teams.length).catch(() => 0),
      // Счётчик раздела «Дела» — все дела на дорогах, включённые и выключенные, без дел Каменоломни (решения владельца 05.10 и 07.10).
      api<{ deeds: Array<{ quarry?: boolean }> }>(`/api/games/${id}/deeds`).then((r) => r.deeds.filter((d) => !d.quarry).length).catch(() => 0),
      active ? api<{ tasks: unknown[] }>(`/api/games/${id}/submissions`).then((r) => r.tasks.length).catch(() => 0) : 0,
      // Сдачи Каменоломни тоже ждут проверки — считаем их в кружке «Проверка» (замечание владельца 07.10).
      active ? api<{ works: unknown[] }>(`/api/games/${id}/quarry/submissions`).then((r) => r.works.length).catch(() => 0) : 0,
      // Сдачи срочных заданий с разбитых кораблей (решение владельца 04.11) — в тот же кружок «Проверка».
      active ? api<{ works: unknown[] }>(`/api/games/${id}/wrecks/submissions`).then((r) => r.works.length).catch(() => 0) : 0,
      // Идущие испытания — как на вкладке «Идут» в блоке «Испытания» (решение владельца 04.11: «если активных испытаний 3»).
      active ? api<{ battles: Array<{ status: string }> }>(`/api/games/${id}/battles`).then((r) => r.battles.filter((b) => b.status === "ATTACK" || b.status === "DEFENSE" || b.status === "QUEUED").length).catch(() => 0) : 0,
      // Блоки городской стены на проверке (замечание владельца 02.11: «почему нет уведомления на плитке про стены») — в тот же кружок.
      active ? api<{ blocks: Array<{ status: string }> }>(`/api/games/${id}/walls`).then((r) => r.blocks.filter((b) => b.status === "SUBMITTED").length).catch(() => 0) : 0,
      status !== "FINISHED" ? api<{ recipients: unknown[] }>(`/api/games/${id}/recipients`).then((r) => r.recipients.length).catch(() => 0) : 0,
      // Отчёты о визитах, ждущие решения, — второй значок на плитке «Проверка» (решение владельца 29.10): сдачи дел и визиты считаются порознь.
      active ? api<{ visits: Array<{ status: string }> }>(`/api/games/${id}/visits`).then((r) => r.visits.filter((v) => v.status === "SUBMITTED").length).catch(() => 0) : 0,
    ]);
    setCounts({ teams, deeds, submissions, quarry, wrecks, battles, walls, recipients, visits });
  }, [id]);

  const loadAll = useCallback(() => { load().catch((e) => setError(e instanceof ApiError ? e.message : t("Ошибка сети"))); void loadProgress(); }, [load, loadProgress]);
  useEffect(() => { loadAll(); }, [loadAll]);
  // Черновик без карты: сразу показать чек-лист подготовки (обзор), карту всё равно ещё смотреть не на что.
  const autoOpened = useRef(false);
  useEffect(() => { if (game && game.status === "DRAFT" && hexes.length === 0 && !autoOpened.current && !location.hash) { autoOpened.current = true; setTab("overview"); } }, [game, hexes.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (game) void loadCounts(game.status); }, [game?.status, version, loadCounts]); // eslint-disable-line react-hooks/exhaustive-deps

  async function generate() {
    if (nodes.length > 0 && !(await confirm(t("Города и старты будут расставлены заново."), { title: t("Сгенерировать карту заново?"), okLabel: t("Сгенерировать") }))) return;
    setBusy(true); setGenError(null);
    try {
      const r = await api<{ seed: number; stats: MapStats }>(`/api/games/${id}/generate`, { method: "POST", body: JSON.stringify({}) });
      setStats(r.stats);
      await load();
      bump();
      notify(t("Карта готова"));
    } catch (e) {
      setGenError(e instanceof ApiError ? e.message : t("Ошибка сети"));
    } finally { setBusy(false); }
  }

  const { user } = useAuth();
  const narrow = useMediaQuery("(max-width: 767px)");
  const canDelete = Boolean(game) && game!.status !== "ACTIVE" && (game!.createdById === user?.id || user?.platformRole === "SUPERADMIN");
  async function removeGame() {
    if (!game) return;
    const what = game.status === "DRAFT" ? t("Черновик «{name}» будет удалён вместе с командами и картой.", { name: game.name }) : t("Игра «{name}» исчезнет из ваших игр. У участников она останется: карта, команды, летопись, награды.", { name: game.name });
    if (!(await confirm(what, { title: t("Удалить игру?"), okLabel: t("Удалить"), danger: true }))) return;
    try { await api(`/api/games/${game.id}`, { method: "DELETE" }); notify(t("Игра удалена")); navigate("/", { replace: true }); }
    catch (e) { notify(e instanceof ApiError ? e.message : t("Ошибка сети"), "bad"); }
  }

  if (error && !game) return <><Back to="/" label={t("Мои игры")} /><div className="card"><ErrorState text={error} onRetry={loadAll} /></div></>;
  // Загрузка — на том же фоне, что и экран карты, без карточки: иначе при входе в игру на миг мелькала белая плашка.
  // Сначала кадр с заглушкой, потом тяжёлая карта (замечание владельца 24.10: «у админа просто тормозит кнопка, а потом
  // открывается карта» — с готовыми данными карта строилась прямо в нажатии; у участника оболочка уже шла первым кадром).
  if (!game || !painted) return <div className="admin-screen"><div className="admin-empty"><div className="admin-loading"><LoadingState rows={3} /></div></div></div>;
  const active = game.status === "ACTIVE";
  const draft = game.status === "DRAFT";
  // Испытания на проверке — отдельным значком с волной, а не в кружке дел (замечание владельца 04.11: «показывается значок дела, а не значок испытания»).
  const reviewCount = counts.submissions + counts.quarry + counts.wrecks;
  const hasMap = hexes.length > 0;
  const refresh = () => { void load(); void loadProgress(); };

  const sections: Array<{ key: Tab; label: string; icon: string; count?: number; hot?: boolean; /** Второй счётчик в правом нижнем углу плитки: отчёты о визитах. */ count2?: number; count2Label?: string; /** Третий счётчик в левом нижнем углу: блоки стен на проверке (решение владельца 02.11: «отдельный красный значок стены»). */ count3?: number; count3Label?: string; /** Четвёртый счётчик в левом верхнем углу: испытания с записями на проверке (решение владельца 04.11). */ count4?: number; count4Label?: string }> = [
    { key: "overview", label: t("Летопись"), icon: "feather" },
    { key: "teams", label: t("Команды"), icon: "users", count: counts.teams },
    { key: "deeds", label: t("Дела"), icon: "scroll", count: counts.deeds },
    { key: "review", label: t("Проверка"), icon: "check", count: reviewCount, hot: true, count2: counts.visits, count2Label: t("Отчёты о визитах на проверке: {n}", { n: counts.visits }), count3: counts.walls, count3Label: t("Блоки стен на проверке: {n}", { n: counts.walls }), count4: counts.battles, count4Label: t("Идущих испытаний: {n}", { n: counts.battles }) },
    { key: "analytics", label: t("Аналитика"), icon: "chart" },
    { key: "awards", label: t("Награды"), icon: "trophy" },
    { key: "settings", label: t("Настройки"), icon: "settings" },
  ];
  // На телефоне настройки — маленькая шестерёнка в правом верхнем углу, а не плитка дока (решение владельца 29.10).
  const dock = narrow ? sections.filter((s) => s.key !== "settings") : sections;
  const open = tab === "map" ? null : tab;
  const closePopup = () => setTab("map");
  const titleOf = sections.find((s) => s.key === open);

  return (
    // with-popup: раздел открыт — панель разделов, шапка и шестерёнка стоят выше листа и затемнения (admin.css).
    <div className={"admin-screen" + (open ? " with-popup" : "")} ref={setScreenEl}>
      <div className="admin-map-area">
        {hasMap ? (
          <AdminMap fullscreen at={at} gameId={game.id} timeZone={(game.settings as { rules?: { timeZone?: string } }).rules?.timeZone} storms={(game.settings as { rules?: { storms?: StormSlot[] } }).rules?.storms} hexes={hexes} nodes={nodes} edges={edges} progress={shown} cities={shownCities} battles={at ? [] : progress?.battles ?? null} victory={progress?.victory ?? null} version={version} onReview={game.status === "FINISHED" ? undefined : () => setTab("review")} closed={game.status === "FINISHED"} focus={mapFocus} />
        ) : (
          <div className="admin-empty">
            <div className="card">
              <EmptyState icon="map" text={draft ? t("Карта ещё не создана.") : t("Карты нет.")} action={draft ? <button type="button" onClick={() => void generate()} disabled={busy}><Icon name="refresh" />{t("Сгенерировать карту")}</button> : undefined} />
              {genError && <p className="error">{genError}</p>}
            </div>
          </div>
        )}
        {hasMap && progress?.startedAt && <div className="admin-timeline"><TimelineDock moves={moves} startedAt={progress.startedAt} at={at} onChange={setAt} /></div>}
      </div>

      <div className="admin-top">
        <Link to={observer ? "/admin/games" : "/"} className="btn secondary icon hud-btn" aria-label={observer ? t("Все игры") : t("Мои игры")} title={observer ? t("Все игры") : t("Мои игры")}><Icon name="back" /></Link>
        <div className="admin-title" title={game.name}>
          <span className="name">{game.name}</span>
          <Chip tone={draft ? "warn" : active ? "ok" : "neutral"}>{draft ? t("черновик") : active ? t("идёт") : t("завершена")}</Chip>
          {observer && <Chip tone="info" icon="eye" title={t("Вы смотрите эту игру как наблюдатель: изменить ничего нельзя, участники и администраторы вас не видят")}>{t("наблюдение")}</Chip>}
        </div>
        {canDelete && <ActionMenu label={t("Ещё")} items={[{ label: t("Удалить игру"), icon: "trash", danger: true, onSelect: () => void removeGame() }]} />}
      </div>

      {narrow && <button type="button" className={"secondary icon hud-btn admin-gear" + (open === "settings" ? " on" : "")} aria-pressed={open === "settings"} aria-label={t("Настройки")} title={t("Настройки")} onClick={() => setTab(open === "settings" ? "map" : "settings")}><Icon name="settings" /></button>}
      <nav className="admin-dock" aria-label={t("Разделы игры")}>
        {dock.map((s) => (
          <button key={s.key} type="button" className={"dock-btn" + (open === s.key ? " on" : "")} aria-pressed={open === s.key} onClick={() => setTab(open === s.key ? "map" : s.key)}>
            <Icon name={s.icon} />
            <span className="lbl">{s.label}</span>
            {s.count ? <span className={"badge" + (s.hot ? " hot" : "") + (s.count2 !== undefined ? " deeds" : "")}>{s.count2 !== undefined && <Icon name="scroll" />}{s.count}</span> : null}
            {s.count2 ? <span className="badge hot visits" title={s.count2Label} aria-label={s.count2Label}><Icon name="city" />{s.count2}</span> : null}
            {s.count3 ? <span className="badge hot walls" title={s.count3Label} aria-label={s.count3Label}><Icon name="wall" />{s.count3}</span> : null}
            {s.count4 ? <span className="badge hot trials" title={s.count4Label} aria-label={s.count4Label}><Icon name="wave" />{s.count4}</span> : null}
          </button>
        ))}
      </nav>

      {open && screenEl && (
        <Sheet size="lg" container={screenEl} className="admin-popup" onClose={closePopup} head={<h2 className="row"><span className="ico"><Icon name={titleOf?.icon ?? "map"} /></span>{titleOf?.label}</h2>}>
          {open === "overview" && (
            <div key="overview">
              {draft && (
                <>
                  <StartBlock
                    gameId={game.id} version={version} onStarted={refresh}
                    hasMap={hasMap} nodeCount={nodes.length} cityCount={nodes.filter((n) => n.kind === "CITY").length} stats={stats}
                    onGenerate={() => void generate()} generating={busy} generateError={genError}
                    teams={counts.teams} teamCount={game.teamCount} deeds={counts.deeds} recipients={counts.recipients}
                    goTo={setTab} goToRecipients={() => { setTab("settings"); let n = 0; const tick = () => { const el = document.getElementById("recipients"); if (el) { el.scrollIntoView({ behavior: "smooth", block: "start" }); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 2600); } else if (n++ < 30) requestAnimationFrame(tick); }; requestAnimationFrame(tick); }}
                  />
                </>
              )}
              {game.status === "FINISHED" && <FinishBlock gameId={game.id} status={game.status} version={version} onChanged={refresh} />}
              {game.status !== "DRAFT" && <JournalAdmin gameId={game.id} version={version} active={active} onShowOnMap={showOnMap} />}
            </div>
          )}
          {open === "teams" && <div key="teams"><TeamsBlock gameId={game.id} teamCount={game.teamCount} status={game.status} version={version} onChange={bump} goToSettings={() => setTab("settings")} onShowOnMap={showOnMap} /></div>}
          {open === "deeds" && <div key="deeds"><DeedsBlock gameId={game.id} mode="roads" closed={game.status === "FINISHED"} version={version} onChange={bump} onShowOnMap={showOnMap} /></div>}
          {open === "review" && (active ? (
            <div key="review">
              <SubmissionsBlock gameId={game.id} version={version} onDecided={() => { void loadProgress(); bump(); }} onShowOnMap={showOnMap} />
              <QuarryBlock gameId={game.id} version={version} onDecided={() => { void loadProgress(); bump(); }} />
              <WrecksBlock gameId={game.id} version={version} onDecided={() => { void loadProgress(); bump(); }} />
              <BattlesBlock gameId={game.id} version={version} onDecided={() => { void loadProgress(); bump(); }} />
              <WallsBlock gameId={game.id} version={version} onDecided={() => { void loadProgress(); bump(); }} />
              <VisitsBlock gameId={game.id} version={version} onDecided={() => { void loadProgress(); bump(); }} />
              <PassagesBlock gameId={game.id} version={version} />
            </div>
          ) : (
            <div className="card"><EmptyState icon="check" text={draft ? t("Появится после старта игры.") : t("Игра завершена: проверять больше нечего.")} /></div>
          ))}
          {open === "awards" && <div key="awards"><AdminAwards gameId={game.id} version={version} /></div>}
          {/* До старта графиков нет и код их не грузится: вместо вечной заглушки загрузки — понятная надпись (замечание 11.11). */}
          {open === "analytics" && <div key="analytics">{draft ? <div className="card"><EmptyState icon="chart" text={t("Появится после старта игры: темп взятия городов, дела и стихи по дням.")} /></div> : Analytics ? <Analytics gameId={game.id} version={version} /> : <div className="card"><LoadingState /></div>}</div>}
          {open === "settings" && (
            <div key="settings">
              <SettingsBlock key={game.teamCount + ":" + game.name} game={game} onSaved={() => { void load(); bump(); }} />
              {active && <FinishBlock gameId={game.id} status={game.status} version={version} onChanged={refresh} part="rest" />}
              {game.status !== "FINISHED" && <RecipientsBlock gameId={game.id} status={game.status} version={version} />}
              <AdminsBlock gameId={game.id} version={version} />
              <PushToggle compact />
            </div>
          )}
        </Sheet>
      )}
    </div>
  );
}
