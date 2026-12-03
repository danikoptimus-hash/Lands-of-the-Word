import { afterAll, beforeAll, expect, it, vi } from "vitest";

const counter = vi.hoisted(() => ({ n: 0 }));
vi.mock("./db.js", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  prisma.$on("query" as never, (() => { counter.n++; }) as never);
  return { prisma };
});

const { buildApp } = await import("./app.js");
const { prisma } = await import("./db.js");
const { cleanupFixtures, readyForStart, registerVerified, setGamePhase } = await import("./testAuth.js");

const app = await buildApp({ NODE_ENV: "test", SESSION_SECRET: "test-secret-please" });
const stamp = Date.now() % 100000;
const nicks = { admin: `zm_adm_${stamp}`, cap1: `zm_c1_${stamp}`, cap2: `zm_c2_${stamp}` };
const ck: Record<string, string> = {};
const post = (url: string, cookie: string, payload: unknown = {}) => app.inject({ method: "POST", url, headers: { cookie }, payload: payload as Record<string, unknown> });
let gameId = "", team1 = "";

beforeAll(async () => {
  await app.ready();
  for (const [k, v] of Object.entries(nicks)) ck[k] = (await registerVerified(app, { nickname: v, password: "secret123" })).headers["set-cookie"] as string;
  const invite = async (teamId: string) => (await post(`/api/games/${gameId}/teams/${teamId}/invites`, ck.admin, { role: "CAPTAIN" })).json().invite.token as string;
  gameId = (await post("/api/games", ck.admin, { name: "Замер", teamCount: 2 })).json().game.id;
  await post(`/api/games/${gameId}/generate`, ck.admin);
  team1 = (await post(`/api/games/${gameId}/teams`, ck.admin, { name: "Альфа" })).json().team.id;
  const team2 = (await post(`/api/games/${gameId}/teams`, ck.admin, { name: "Бета" })).json().team.id;
  await post(`/api/invites/${await invite(team1)}/accept`, ck.cap1);
  await post(`/api/invites/${await invite(team2)}/accept`, ck.cap2);
  await post(`/api/games/${gameId}/deeds/import-default`, ck.admin);
  await readyForStart(app, gameId, ck.admin);
  await setGamePhase(app, gameId, ck.admin, "day");
  await post(`/api/games/${gameId}/start`, ck.admin);
}, 90_000);

afterAll(async () => {
  await prisma.teamEdgeTask.deleteMany({ where: { gameId } });
  await prisma.game.deleteMany({ where: { id: gameId } });
  await cleanupFixtures(gameId);
  await prisma.user.deleteMany({ where: { nickname: { in: Object.values(nicks) } } });
  await app.close();
});

it("замер запросов", async () => {
  const mine = await prisma.teamEdgeTask.findMany({ where: { gameId, teamId: team1, status: "OPEN", sea: false }, take: 2 });
  const others = await prisma.teamEdgeTask.findMany({ where: { gameId, NOT: { teamId: team1 }, status: "OPEN", sea: false }, take: 2 });
  const open = [...mine, ...others];
  console.log("ZAMER tasks", mine.length, others.length);
  const cap1Id = (await prisma.user.findUniqueOrThrow({ where: { nickname: nicks.cap1 } })).id;
  const out: Record<string, number[]> = { take: [], release: [], decide: [] };
  for (let i = 0; i < 2; i++) {
    let before = counter.n;
    const t = await post(`/api/games/${gameId}/edge-tasks/${open[i]!.id}/take`, ck.cap1);
    await new Promise((r) => setTimeout(r, 300));
    out.take!.push(counter.n - before);
    expect(t.statusCode, t.body).toBe(200);
    before = counter.n;
    await post(`/api/games/${gameId}/edge-tasks/${open[i]!.id}/release`, ck.cap1);
    await new Promise((r) => setTimeout(r, 300));
    out.release!.push(counter.n - before);
  }
  for (let i = 2; i < 4; i++) {
    await prisma.teamEdgeTask.update({ where: { id: open[i]!.id }, data: { status: "SUBMITTED", takenById: cap1Id, takenAt: new Date(), submittedAt: new Date() } });
    await new Promise((r) => setTimeout(r, 300));
    const before = counter.n;
    const d = await post(`/api/games/${gameId}/edge-tasks/${open[i]!.id}/decide`, ck.admin, { approve: true, comment: "" });
    await new Promise((r) => setTimeout(r, 500));
    out.decide!.push(counter.n - before);
    expect(d.statusCode, d.body).toBe(200);
  }
  console.log("ZAMER " + JSON.stringify(out));
}, 60_000);
