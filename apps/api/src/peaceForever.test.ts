import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { buildApp } from "./app.js";
import { prisma } from "./db.js";
import { cleanupFixtures, readyForStart, registerVerified, setGamePhase } from "./testAuth.js";
import { proposePeace, undoTermlessDoubling } from "./services/peace.js";
import { defenseNeed, defenseNeedReal } from "./services/battles.js";
import { outbox } from "./services/mail.js";

/**
 * Мир без срока и защита ×2 (решение владельца 29.11: «для тех команд, которые заключили навсегда, отмени X2. Потому
 * что это несправедливо. Нужно отменить X2 во всех текущих активных сессиях… И сейчас нужно проверить, чтобы такой
 * функции заключить навсегда не было, только на время»).
 */
const app = await buildApp({ NODE_ENV: "test", SESSION_SECRET: "test-secret-please" });
const stamp = Date.now() % 100000;
const nicks = { admin: `pf_adm_${stamp}`, cap1: `pf_c1_${stamp}`, cap2: `pf_c2_${stamp}`, cap3: `pf_c3_${stamp}` };
const ck: Record<keyof typeof nicks, string> = { admin: "", cap1: "", cap2: "", cap3: "" };
let gameId = "", t1 = "", t2 = "", t3 = "", rutKey = "";
const content = JSON.parse(await readFile(new URL("../../../content/cities/rut.json", import.meta.url), "utf8")) as { tasks: unknown[] };
const allTasks = content.tasks.map((_, i) => i);
const post = (url: string, cookie: string, payload: unknown = {}) => app.inject({ method: "POST", url, headers: { cookie }, payload: payload as Record<string, unknown> });
const get = (url: string, cookie: string) => app.inject({ method: "GET", url, headers: { cookie } });
type BattleView = { id: string; status: string; violation: boolean; defenseFactor: number; defenseNeed: number; defenseNeedReal?: number; mySide: string | null; allyCandidates: Array<{ id: string }> };
const battlesOf = async (cookie: string) => (await get(`/api/games/${gameId}/my-battles`, cookie)).json().battles as BattleView[];
const live = (b: BattleView) => b.status === "QUEUED" || b.status === "ATTACK";
/** Старый мир без срока (days null) или до конца игры (days 0) из партий до правила 22.10: так он лежит в базе. */
const oldPeace = (fromId: string, toId: string, days: null | 0 = null) => prisma.peace.create({ data: { gameId, fromId, toId, status: "ACTIVE", days, until: null, decidedAt: new Date() } });
/** Закрыть идущий вызов прямо в базе, без штрафа за отмену, чтобы следующий шаг мог бросить вызов тому же городу. */
const closeLive = () => prisma.battle.updateMany({ where: { gameId, status: { in: ["QUEUED", "ATTACK", "DEFENSE"] } }, data: { status: "CANCELLED", resolvedAt: new Date() } });
const silent = { info: () => undefined };

beforeAll(async () => {
  await app.ready();
  for (const k of Object.keys(nicks) as Array<keyof typeof nicks>) { const r = await registerVerified(app, { nickname: nicks[k], password: "secret123", email: `${nicks[k]}@example.com` }); ck[k] = r.headers["set-cookie"] as string; }
  gameId = (await post("/api/games", ck.admin, { name: "Мир без срока", teamCount: 3 })).json().game.id;
  await post(`/api/games/${gameId}/generate`, ck.admin);
  const mk = async (name: string, cookie: string) => { const tid = (await post(`/api/games/${gameId}/teams`, ck.admin, { name })).json().team.id; const inv = await post(`/api/games/${gameId}/teams/${tid}/invites`, ck.admin, { role: "CAPTAIN" }); await post(`/api/invites/${inv.json().invite.token}/accept`, cookie); return tid; };
  t1 = await mk("Хранители", ck.cap1); t2 = await mk("Нарушители", ck.cap2); t3 = await mk("Соседи", ck.cap3);
  await post(`/api/games/${gameId}/deeds/import-default`, ck.admin);
  await readyForStart(app, gameId, ck.admin);
  await setGamePhase(app, gameId, ck.admin, "morning");
  const st = await post(`/api/games/${gameId}/start`, ck.admin); expect(st.statusCode, st.body).toBe(200);
  rutKey = (await prisma.mapNode.findFirstOrThrow({ where: { gameId, bookCode: "rut" } })).key;
  const genKey = (await prisma.mapNode.findFirstOrThrow({ where: { gameId, bookCode: "gen" } })).key;
  await prisma.teamNodeState.createMany({ data: [{ teamId: t1, nodeKey: rutKey }, { teamId: t2, nodeKey: rutKey }, { teamId: t1, nodeKey: genKey }] });
  await prisma.teamCityState.createMany({ data: [
    { gameId, teamId: t1, nodeKey: genKey, orderSolved: true, doneTasks: [], capturedAt: new Date(), isCapital: true },
    { gameId, teamId: t1, nodeKey: rutKey, orderSolved: true, doneTasks: allTasks, capturedAt: new Date() },
    { gameId, teamId: t2, nodeKey: rutKey, orderSolved: true, doneTasks: allTasks },
  ] });
});
afterAll(async () => { await cleanupFixtures(gameId); await prisma.game.deleteMany({ where: { id: gameId } }); await prisma.user.deleteMany({ where: { nickname: { in: Object.values(nicks) } } }); await app.close(); });

describe("мир без срока не удваивает защиту", () => {
  it("три команды: мир без срока нарушается как раньше — союзник, множитель 1", async () => {
    const p = await oldPeace(t2, t1);
    const war = (await get(`/api/games/${gameId}/my-city/${rutKey}/war`, ck.cap2)).json();
    expect(war.peace).toMatchObject({ days: null, defenseFactor: 1, allyCall: true });
    const declared = await post(`/api/games/${gameId}/my-city/${rutKey}/war`, ck.cap2, { bid: 10 });
    expect(declared.statusCode, declared.body).toBe(201);
    expect(await prisma.peace.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ status: "ENDED", violated: true, endedById: t2 });
    const b = (await battlesOf(ck.cap1)).find(live)!;
    expect(b).toMatchObject({ violation: true, defenseFactor: 1, defenseNeed: 10, mySide: "DEFENSE" });
    expect(b.allyCandidates.map((t) => t.id)).toEqual([t3]);
    await closeLive();
  });

  it("две команды: вызов при мире без срока — мир нарушен, защита не удвоена, хранители видят вызов", async () => {
    await prisma.team.update({ where: { id: t3 }, data: { status: "defeated" } });
    const p = await oldPeace(t1, t2);
    const war = (await get(`/api/games/${gameId}/my-city/${rutKey}/war`, ck.cap2)).json();
    expect(war.peace).toMatchObject({ days: null, defenseFactor: 1, allyCall: false });
    const declared = await post(`/api/games/${gameId}/my-city/${rutKey}/war`, ck.cap2, { bid: 10 });
    expect(declared.statusCode, declared.body).toBe(201);
    expect(await prisma.peace.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ status: "ENDED", violated: true, endedById: t2 });
    const b = (await battlesOf(ck.cap1)).find(live)!;
    expect(b).toMatchObject({ violation: true, defenseFactor: 1, defenseNeed: 10, mySide: "DEFENSE" });
    expect(b.allyCandidates).toEqual([]);
    expect((await post(`/api/games/${gameId}/battles/${b.id}/allies`, ck.cap1, { teamId: t3 })).statusCode).toBe(409);
    await closeLive();
  });

  it("две команды: мир до конца игры (days 0) — тоже без ×2", async () => {
    const p = await oldPeace(t2, t1, 0);
    const war = (await get(`/api/games/${gameId}/my-city/${rutKey}/war`, ck.cap2)).json();
    expect(war.peace).toMatchObject({ days: 0, defenseFactor: 1, allyCall: false });
    const declared = await post(`/api/games/${gameId}/my-city/${rutKey}/war`, ck.cap2, { bid: 10 });
    expect(declared.statusCode, declared.body).toBe(201);
    expect(await prisma.peace.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ status: "ENDED", violated: true, endedById: t2 });
    const b = (await battlesOf(ck.cap1)).find(live)!;
    expect(b).toMatchObject({ violation: true, defenseFactor: 1, defenseNeed: 10, mySide: "DEFENSE" });
    await closeLive();
  });

  it("две команды: мир на срок по-прежнему удваивает защиту", async () => {
    expect((await post(`/api/games/${gameId}/peace`, ck.cap2, { teamId: t1, days: 7 })).statusCode).toBe(200);
    const inc = ((await get(`/api/games/${gameId}/peace`, ck.cap1)).json().teams as Array<{ team: { id: string }; peaceId: string }>).find((x) => x.team.id === t2)!;
    expect((await post(`/api/games/${gameId}/peace/${inc.peaceId}/accept`, ck.cap1)).statusCode).toBe(200);
    const war = (await get(`/api/games/${gameId}/my-city/${rutKey}/war`, ck.cap2)).json();
    expect(war.peace).toMatchObject({ days: 7, defenseFactor: 2, allyCall: false });
    expect(war.peace.until).toBeTruthy();
    const declared = await post(`/api/games/${gameId}/my-city/${rutKey}/war`, ck.cap2, { bid: 10 });
    expect(declared.statusCode, declared.body).toBe(201);
    const b = (await battlesOf(ck.cap1)).find(live)!;
    expect(b).toMatchObject({ violation: false, defenseFactor: 2, defenseNeed: 10, defenseNeedReal: 5 });
    await closeLive();
  });
});

describe("мир заключается только на срок", () => {
  it("предложить мир без срока, на 0 дней, отрицательный или дробный срок нельзя", async () => {
    for (const days of [undefined, null, 0, -3, 2.5, "7"]) {
      const r = await post(`/api/games/${gameId}/peace`, ck.cap1, { teamId: t2, ...(days === undefined ? {} : { days }) });
      expect(r.statusCode, `days=${String(days)}`).toBe(400);
    }
    for (const days of [0, -1, 1.5, Number.NaN]) expect((await proposePeace(gameId, t1, t2, days)).ok).toBe(false);
    expect(await prisma.peace.count({ where: { gameId, status: "PROPOSED" } })).toBe(0);
  });

  it("старое предложение без срока или «до конца игры» принять нельзя, отклонить можно", async () => {
    for (const days of [null, 0]) {
      const offer = await prisma.peace.create({ data: { gameId, fromId: t2, toId: t1, status: "PROPOSED", days } });
      const r = await post(`/api/games/${gameId}/peace/${offer.id}/accept`, ck.cap1);
      expect(r.statusCode, `days=${String(days)}`).toBe(409);
      expect((await prisma.peace.findUniqueOrThrow({ where: { id: offer.id } })).status).toBe("PROPOSED");
      expect((await post(`/api/games/${gameId}/peace/${offer.id}/decline`, ck.cap1)).statusCode).toBe(200);
    }
    expect(await prisma.peace.count({ where: { gameId, status: "ACTIVE" } })).toBe(0);
  });
});

describe("задача запуска: ×2 от мира без срока снимается с идущих вызовов", () => {
  it("идущий вызов с ×2 от мира без срока или до конца игры → 1; от мира на срок и разрешённые не тронуты; повтор ничего не меняет", async () => {
    const hour = 3_600_000, base = Date.now() - 10 * hour;
    const mk = async (at: number, status: "QUEUED" | "ATTACK" | "DEFENSE" | "REPELLED", days: number | null) => {
      const b = await prisma.battle.create({ data: { gameId, nodeKey: rutKey, bookCode: "rut", attackerId: t2, defenderId: t1, bid: 30, status, defenseFactor: 2, defenseCap: 50, declaredAt: new Date(at) } });
      await prisma.peace.create({ data: { gameId, fromId: t1, toId: t2, status: "ENDED", days, until: days ? new Date(at + days * 86_400_000) : null, decidedAt: new Date(at - hour), endedAt: new Date(at + 40), endedById: t2, violated: true } });
      return b.id;
    };
    const termless = await mk(base, "DEFENSE", null);
    const termlessQueued = await mk(base + hour, "QUEUED", null);
    const untilEnd = await mk(base + 5 * hour, "ATTACK", 0);
    const term = await mk(base + 2 * hour, "ATTACK", 7);
    const resolved = await mk(base + 3 * hour, "REPELLED", null);
    // Вызов с ×2, у которого нет записи нарушенного мира рядом по времени, не трогается: связь не доказана.
    const unlinked = (await prisma.battle.create({ data: { gameId, nodeKey: rutKey, bookCode: "rut", attackerId: t2, defenderId: t1, bid: 30, status: "QUEUED", defenseFactor: 2, defenseCap: 50, declaredAt: new Date(base + 4 * hour) } })).id;
    // Мир без срока, нарушенный теми же претендентами в те же секунды, но с другой командой, вызов не исправляет.
    const otherPairAt = base + 6 * hour;
    const otherPair = (await prisma.battle.create({ data: { gameId, nodeKey: rutKey, bookCode: "rut", attackerId: t2, defenderId: t1, bid: 30, status: "ATTACK", defenseFactor: 2, defenseCap: 50, declaredAt: new Date(otherPairAt) } })).id;
    await prisma.peace.create({ data: { gameId, fromId: t2, toId: t3, status: "ENDED", days: null, decidedAt: new Date(otherPairAt - hour), endedAt: new Date(otherPairAt + 40), endedById: t2, violated: true } });
    outbox.length = 0;
    expect(await undoTermlessDoubling(silent)).toBeGreaterThanOrEqual(3);
    // Известие обеим командам о каждом исправленном вызове (3 вызова — по 3 письма), с новым числом.
    const restored = (to: string) => outbox.filter((m) => m.to === `${to}@example.com` && m.subject.includes("больше не удвоена"));
    for (let i = 0; i < 100 && (restored(nicks.cap1).length < 3 || restored(nicks.cap2).length < 3); i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200));
    expect(restored(nicks.cap1).length).toBe(3);
    expect(restored(nicks.cap2).length).toBe(3);
    expect(restored(nicks.cap1)[0]!.text).toContain("для ответа вашему городу Руфь теперь нужно столько стихов, сколько ставка, а не вдвое больше — 30.");
    expect(restored(nicks.cap2)[0]!.text).toContain("хранителям города Руфь теперь нужно столько стихов, сколько ставка, а не вдвое больше — 30.");
    expect(restored(nicks.cap3).length).toBe(0);
    const row = (id: string) => prisma.battle.findUniqueOrThrow({ where: { id } });
    for (const id of [termless, termlessQueued, untilEnd]) {
      const b = await row(id);
      expect(b).toMatchObject({ defenseFactor: 1, violation: true, bid: 30 });
      expect(defenseNeed(b)).toBe(30); expect(defenseNeedReal(b)).toBe(30);
    }
    for (const id of [term, resolved, unlinked, otherPair]) {
      const b = await row(id);
      expect(b).toMatchObject({ defenseFactor: 2, violation: false });
      // ×2 остался: нужно 30 зачтённых, то есть 15 настоящих стихов (каждый за два, решение владельца 29.11).
      expect(defenseNeed(b)).toBe(30); expect(defenseNeedReal(b)).toBe(15);
    }
    outbox.length = 0;
    expect(await undoTermlessDoubling(silent)).toBe(0);
    await new Promise((r) => setTimeout(r, 300));
    expect(outbox.filter((m) => m.subject.includes("больше не удвоена")).length).toBe(0);
    expect((await row(termless)).defenseFactor).toBe(1);
    expect((await row(untilEnd)).defenseFactor).toBe(1);
    expect((await row(term)).defenseFactor).toBe(2);
    await closeLive();
  });
});
