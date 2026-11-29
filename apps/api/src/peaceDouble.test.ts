import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { buildApp } from "./app.js";
import { prisma } from "./db.js";
import { cleanupFixtures, readyForStart, registerVerified, setGamePhase } from "./testAuth.js";
import { defenseNeed, defenseNeedReal, launchAttack, maybeRepel, noticeDoubleRecount } from "./services/battles.js";
import { dropSettings } from "./services/gameSettings.js";
import { outbox } from "./services/mail.js";
import { applyWall } from "./services/wall.js";

/**
 * Защита ×2 при нарушении мира на срок в игре из двух команд (решение владельца 22.10, уточнено 29.11: «Хранители учат
 * 10 а считается за 20!!!!»): каждый стих хранителей в ответе считается за два, потребность — ставка.
 */
const app = await buildApp({ NODE_ENV: "test", SESSION_SECRET: "test-secret-please" });
const stamp = Date.now() % 100000;
const nicks = { admin: `pd_adm_${stamp}`, cap1: `pd_c1_${stamp}`, cap2: `pd_c2_${stamp}`, m1: `pd_m1_${stamp}`, w1: `pd_w1_${stamp}` };
const ck: Record<keyof typeof nicks, string> = { admin: "", cap1: "", cap2: "", m1: "", w1: "" };
const uid: Record<string, string> = {};
let gameId = "", t1 = "", t2 = "", rutKey = "";
const content = JSON.parse(await readFile(new URL("../../../content/cities/rut.json", import.meta.url), "utf8")) as { tasks: unknown[] };
const allTasks = content.tasks.map((_, i) => i);
const post = (url: string, cookie: string, payload: unknown = {}) => app.inject({ method: "POST", url, headers: { cookie }, payload: payload as Record<string, unknown> });
const get = (url: string, cookie: string) => app.inject({ method: "GET", url, headers: { cookie } });
const silent = { info: () => undefined };
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
type View = { id: string; status: string; defenseFactor: number; defenseNeed: number; defenseNeedReal: number; defenseSum: number; defenseApproved: number; defenseLearned: number; defenseLearnedApproved: number; defenseBid: number | null };
const viewOf = async (id: string) => ((await get(`/api/games/${gameId}/my-battles`, ck.cap1)).json().battles as View[]).find((b) => b.id === id)!;
/** Ход ответа по вызову с ×2 (мир на срок нарушен, две команды): отрывок ответа — вся книга. */
const mkDefense = (bid: number, extra: Record<string, unknown> = {}) => prisma.battle.create({ data: {
  gameId, nodeKey: rutKey, bookCode: "rut", attackerId: t2, defenderId: t1, bid, status: "DEFENSE", defenseFactor: 2, defenseCap: 255,
  startedAt: new Date(), attackDoneAt: new Date(), attackApprovedAt: new Date(), attackLaunchedAt: new Date(), defenseDeadline: new Date(Date.now() + 3_600_000), defenseStart: 0, defenseEnd: 84, ...extra,
} });
/** Капитан хранителей отмечает стихи за участника. */
const mark = (battleId: string, who: keyof typeof nicks, verses: number[]) => post(`/api/games/${gameId}/battles/${battleId}/entries`, ck.cap1, { verses, links: [`https://example.com/${who}-${verses[0]}`], forUserId: uid[who] });
const approveAll = async (battleId: string) => {
  const rows = await prisma.battleEntry.findMany({ where: { battleId, side: "DEFENSE", status: "SUBMITTED" } });
  for (const e of rows) expect((await post(`/api/games/${gameId}/battles/${battleId}/entries/${e.id}/decide`, ck.admin, { approve: true })).statusCode).toBe(200);
};

beforeAll(async () => {
  await app.ready();
  for (const k of Object.keys(nicks) as Array<keyof typeof nicks>) { const r = await registerVerified(app, { nickname: nicks[k], password: "secret123", email: `${nicks[k]}@example.com` }); ck[k] = r.headers["set-cookie"] as string; uid[k] = (await prisma.user.findFirstOrThrow({ where: { nickname: nicks[k] } })).id; }
  gameId = (await post("/api/games", ck.admin, { name: "Стих за два", teamCount: 2 })).json().game.id;
  await post(`/api/games/${gameId}/generate`, ck.admin);
  const mk = async (name: string, cookie: string) => { const tid = (await post(`/api/games/${gameId}/teams`, ck.admin, { name })).json().team.id; const inv = await post(`/api/games/${gameId}/teams/${tid}/invites`, ck.admin, { role: "CAPTAIN" }); await post(`/api/invites/${inv.json().invite.token}/accept`, cookie); return tid; };
  t1 = await mk("Хранители", ck.cap1); t2 = await mk("Нарушители", ck.cap2);
  for (const k of ["m1", "w1"] as const) { const inv = await post(`/api/games/${gameId}/teams/${t1}/invites`, ck.admin, { role: "MEMBER" }); await post(`/api/invites/${inv.json().invite.token}/accept`, ck[k]); }
  await prisma.membership.update({ where: { teamId_userId: { teamId: t1, userId: uid.w1! } }, data: { gameRole: "WARRIOR" } });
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

describe("стих хранителей за два", () => {
  it("ставка 10: с 4 стихами ответ не отправить («Выучено 8 из 10»), с 5 — вызов отбит; уровень города — настоящие стихи", async () => {
    const b = await mkDefense(10);
    expect((await mark(b.id, "m1", range(0, 3))).json().sum).toBe(8);
    expect(await viewOf(b.id)).toMatchObject({ defenseFactor: 2, defenseNeed: 10, defenseNeedReal: 5, defenseSum: 8, defenseLearned: 4 });
    const short = await post(`/api/games/${gameId}/battles/${b.id}/submit`, ck.cap1);
    expect(short.statusCode).toBe(409);
    expect(short.json().message).toBe("Выучено 8 из 10 стихов: не хватает 2");
    const five = await mark(b.id, "m1", [4]);
    expect(five.json()).toMatchObject({ sum: 10, learned: 5 });
    expect((await post(`/api/games/${gameId}/battles/${b.id}/submit`, ck.cap1)).statusCode).toBe(200);
    await approveAll(b.id);
    const done = await prisma.battle.findUniqueOrThrow({ where: { id: b.id } });
    expect(done).toMatchObject({ status: "REPELLED", defenseBid: 10 });
    expect((await prisma.mapNode.findUniqueOrThrow({ where: { gameId_key: { gameId, key: rutKey } } })).defenseLevel).toBe(5);
    expect(await viewOf(b.id)).toMatchObject({ defenseApproved: 10, defenseLearnedApproved: 5 });
  });

  it("воин: 3 стиха воина (вес 2) × 2 закрывают ставку 12", async () => {
    const b = await mkDefense(12);
    expect((await mark(b.id, "w1", range(10, 12))).json()).toMatchObject({ sum: 12, learned: 6 });
    expect((await post(`/api/games/${gameId}/battles/${b.id}/submit`, ck.cap1)).statusCode).toBe(200);
    await approveAll(b.id);
    expect(await prisma.battle.findUniqueOrThrow({ where: { id: b.id } })).toMatchObject({ status: "REPELLED", defenseBid: 12 });
  });

  it("предел ответа: ставка 30 при пределе 8 — нужно 8 зачтённых, 4 настоящих", async () => {
    const b = await mkDefense(30, { defenseCap: 8 });
    expect(defenseNeed(b)).toBe(8); expect(defenseNeedReal(b)).toBe(4);
    expect((await mark(b.id, "m1", range(20, 22))).json().sum).toBe(6);
    expect((await post(`/api/games/${gameId}/battles/${b.id}/submit`, ck.cap1)).statusCode).toBe(409);
    expect((await mark(b.id, "m1", [23])).json().sum).toBe(8);
    expect((await post(`/api/games/${gameId}/battles/${b.id}/submit`, ck.cap1)).statusCode).toBe(200);
    await approveAll(b.id);
    expect(await prisma.battle.findUniqueOrThrow({ where: { id: b.id } })).toMatchObject({ status: "REPELLED", defenseBid: 8 });
  });

  it("стена докладывает только недостающее с учётом множителя: ставка 10 — 5 стихов из блока в 10", async () => {
    const block = await prisma.wallBlock.create({ data: { gameId, teamId: t1, nodeKey: rutKey, bookCode: "rut", userId: uid.cap1!, startIdx: 40, endIdx: 49, links: ["https://example.com/wall"], status: "APPROVED", decidedAt: new Date() } });
    const b = await mkDefense(10);
    const r = await applyWall({ ...b, entries: [] });
    expect(r).toMatchObject({ added: 10, burnt: 0, cracked: 1 });
    expect((await prisma.wallBlock.findUniqueOrThrow({ where: { id: block.id } })).missing).toBe(5);
    expect((await viewOf(b.id)).defenseApproved).toBe(10);
    await prisma.battle.update({ where: { id: b.id }, data: { status: "CANCELLED", resolvedAt: new Date() } });
  });

  it("зачтённое при старте ответа: 15 настоящих стихов прошлых ответов × 2 сразу отбивают ставку 20", async () => {
    // Прошлые принятые стихи хранителей этой книги: m1 — 9 (0–4, 20–23), w1 — 3 с весом 2 = 15 настоящих.
    const b = await prisma.battle.create({ data: { gameId, nodeKey: rutKey, bookCode: "rut", attackerId: t2, defenderId: t1, bid: 20, status: "ATTACK", defenseFactor: 2, defenseCap: 255, startedAt: new Date(Date.now() - 3_600_000), attackDoneAt: new Date(), attackApprovedAt: new Date() } });
    outbox.length = 0;
    const r = await launchAttack({ ...b, entries: [] });
    expect(r.ok).toBe(true);
    // Письмо о старте ответа при ×2: сколько настоящих стихов хватит (20 ÷ 2) и зачтённое.
    const letter = () => outbox.find((m) => m.to === `${nicks.cap1}@example.com` && m.subject.includes("пошло время ответа"));
    for (let i = 0; i < 100 && !letter(); i++) await new Promise((res) => setTimeout(res, 20));
    expect(letter()?.text).toContain("Каждый ваш стих считается за два — хватит 10. Уже зачтено: 30.");
    const done = await prisma.battle.findUniqueOrThrow({ where: { id: b.id } });
    expect(done).toMatchObject({ status: "REPELLED", defenseBid: 30 });
  });

  it("закрепление при максимуме — только по настоящим стихам: 170 настоящих (340 зачтённых) из 255 не закрепляют", async () => {
    await prisma.mapNode.update({ where: { gameId_key: { gameId, key: rutKey } }, data: { defenseLevel: 0, lockedUntil: null, maxReachedAt: null } });
    const b = await mkDefense(100, { sumMode: true, defenseDoneAt: new Date() });
    await prisma.battleEntry.createMany({ data: [uid.cap1!, uid.m1!].map((userId) => ({ battleId: b.id, side: "DEFENSE" as const, teamId: t1, userId, startIdx: 0, endIdx: 84, links: ["https://example.com/all"], status: "APPROVED" as const, decidedAt: new Date() })) });
    const full = await prisma.battle.findUniqueOrThrow({ where: { id: b.id }, include: { entries: true } });
    const out = await maybeRepel(full);
    expect(out).toMatchObject({ status: "REPELLED", defenseBid: 340 });
    const node = await prisma.mapNode.findUniqueOrThrow({ where: { gameId_key: { gameId, key: rutKey } } });
    expect(node).toMatchObject({ defenseLevel: 170, lockedUntil: null, maxReachedAt: null });
  });

  it("задача запуска: известие о счёте ×2 — один раз, хранителям и претендентам идущих вызовов, объявленных до неё", async () => {
    await prisma.battle.updateMany({ where: { gameId, status: { in: ["QUEUED", "ATTACK", "DEFENSE"] } }, data: { status: "CANCELLED", resolvedAt: new Date() } });
    await dropSettings(gameId, ["doubleNoticeAt"]);
    const old = new Date("2026-11-20T10:00:00Z");
    await mkDefense(10, { declaredAt: old });                                          // идущий, со старым текстом — известие
    await mkDefense(14, { declaredAt: old, status: "REPELLED", resolvedAt: new Date() }); // разрешённый — нет
    await mkDefense(18, { declaredAt: old, defenseFactor: 1 });                         // без ×2 — нет
    await mkDefense(22, { declaredAt: new Date(Date.now() + 60_000), status: "QUEUED" }); // объявлен после первого запуска — нет
    const quiet = await prisma.game.create({ data: { name: "Без вызовов", status: "ACTIVE", teamCount: 2, createdById: uid.admin! } });
    try {
      outbox.length = 0;
      expect(await noticeDoubleRecount(silent)).toBeGreaterThanOrEqual(1);
      const to = (who: keyof typeof nicks, subj: string) => outbox.filter((m) => m.to === `${nicks[who]}@example.com` && m.subject.includes(subj));
      for (let i = 0; i < 100 && (!to("cap1", "каждый ваш стих").length || !to("cap2", "стихи хранителей").length); i++) await new Promise((res) => setTimeout(res, 20));
      await new Promise((res) => setTimeout(res, 200));
      expect(to("cap1", "каждый ваш стих").map((m) => m.text)).toEqual(["Счёт исправлен: для ответа за город Руфь хватит 5 стихов — каждый ваш стих считается за два, а не нужно вдвое больше ставки.\n\nОткрыть карту команды: " + to("cap1", "каждый ваш стих")[0]!.text.split("Открыть карту команды: ")[1]]);
      expect(to("cap2", "стихи хранителей").length).toBe(1);
      expect(to("cap2", "стихи хранителей")[0]!.text).toContain("Счёт исправлен: стихи хранителей города Руфь считаются за два.");
      expect(to("m1", "каждый ваш стих").length).toBe(1);
      for (const id of [gameId, quiet.id]) expect(((await prisma.game.findUniqueOrThrow({ where: { id } })).settings as Record<string, unknown>).doubleNoticeAt).toBeTruthy();
      // Повторный запуск: отметки стоят — ничего не шлёт.
      outbox.length = 0;
      expect(await noticeDoubleRecount(silent)).toBe(0);
      await new Promise((res) => setTimeout(res, 300));
      expect(outbox.filter((m) => m.subject.includes("считаются за два") || m.subject.includes("считается за два")).length).toBe(0);
    } finally {
      await prisma.game.delete({ where: { id: quiet.id } });
    }
  });
});
