import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { prisma } from "./db.js";
import { expirePeaces } from "./services/peace.js";
import { expirePassages } from "./routes/diplomacy.js";
import { sinkDueWrecks } from "./services/wrecks.js";
import { gameClosed, statusReads } from "./services/gameOpen.js";
import { expireVisits } from "./services/visits.js";
import { cleanupFixtures, readyForStart, registerVerified, setGamePhase } from "./testAuth.js";

/**
 * Завершённая игра закрыта для изменений (решение владельца 03.12: «У админа почему-то после завершения игры можно
 * добавлять дела в этой сессии, которая уже завершена и так далее. Проверить, чтобы админ уже больше ничего не мог там
 * добавлять. Потому что игра завершена.»). Партия доводится до старта, в идущей проверяются те же маршруты (работают),
 * затем администратор завершает её: каждое изменение — 409 `finished`, база не меняется; чтение, удаление игры,
 * список администраторов, переименование команды (решение 22.09) и личная отметка «прочитано» открыты.
 */
const app = await buildApp({ NODE_ENV: "test", SESSION_SECRET: "test-secret-please" });
const stamp = Date.now() % 100000;
const nicks = { admin: `fg_adm_${stamp}`, cap1: `fg_c1_${stamp}`, cap2: `fg_c2_${stamp}`, m1: `fg_m1_${stamp}`, newbie: `fg_nb_${stamp}`, sup: `fg_sup_${stamp}` };
const ck: Record<keyof typeof nicks, string> = { admin: "", cap1: "", cap2: "", m1: "", newbie: "", sup: "" };
const req = (method: "POST" | "PUT" | "PATCH" | "DELETE", url: string, cookie: string, payload: unknown = {}) => app.inject({ method, url, headers: { cookie }, payload: payload as Record<string, unknown> });
const post = (url: string, cookie: string, payload: unknown = {}) => req("POST", url, cookie, payload);
const get = (url: string, cookie: string) => app.inject({ method: "GET", url, headers: { cookie } });
const register = async (nickname: string) => (await registerVerified(app, { nickname, password: "secret123" })).headers["set-cookie"] as string;
const deedPayload = (title: string) => ({ title, description: "Проверка", direction: "Молитва", proofType: "REPORT", canRepeat: true, bookCodes: [], chance: 60 });

let gameId = "", draftId = "", team1 = "", team2 = "", m1Id = "", deedId = "", personId = "", inviteToken = "", openTaskId = "";
const ids = { submitted: "", quarry: "", wreckWork: "", visit: "", wall: "", battle: "", entry: "", cityKey: "", passage: "", wreck: "" };

/** Всё, что изменяющие маршруты администратора и участников могли бы тронуть. */
async function snapshot() {
  const where = { gameId };
  const [deeds, people, teams, invites, members, tasks, quarry, wrecks, visits, walls, battles, entries, journal, penalties, peaces, cities] = await Promise.all([
    prisma.deed.findMany({ where, select: { id: true, title: true, disabled: true }, orderBy: { id: "asc" } }),
    prisma.deedPerson.count({ where }),
    prisma.team.findMany({ where, select: { id: true, status: true, avatarId: true }, orderBy: { id: "asc" } }),
    prisma.invite.count({ where }),
    prisma.membership.findMany({ where: { team: { gameId } }, select: { teamId: true, userId: true, role: true, gameRole: true, deedsFrozenUntil: true }, orderBy: [{ teamId: "asc" }, { userId: "asc" }] }),
    prisma.teamEdgeTask.findMany({ where, select: { id: true, status: true, takenById: true }, orderBy: { id: "asc" } }),
    prisma.quarryWork.findMany({ where, select: { id: true, status: true } }),
    prisma.wreckWork.findMany({ where, select: { id: true, status: true } }),
    prisma.cityVisit.findMany({ where, select: { id: true, status: true } }),
    prisma.wallBlock.findMany({ where, select: { id: true, status: true } }),
    prisma.battle.findMany({ where, select: { id: true, status: true } }),
    prisma.battleEntry.findMany({ where: { battle: { gameId } }, select: { id: true, status: true } }),
    prisma.journal.count({ where }),
    prisma.teamPenalty.count({ where }),
    prisma.peace.count({ where }),
    prisma.teamCityState.findMany({ where, select: { teamId: true, nodeKey: true, capturedAt: true }, orderBy: [{ teamId: "asc" }, { nodeKey: "asc" }] }),
  ]);
  return { deeds, people, teams, invites, members, tasks, quarry, wrecks, visits, walls, battles, entries, journal, penalties, peaces, cities };
}

beforeAll(async () => {
  await app.ready();
  for (const k of Object.keys(nicks) as Array<keyof typeof nicks>) ck[k] = await register(nicks[k]);
  await prisma.user.update({ where: { nickname: nicks.sup }, data: { platformRole: "SUPERADMIN" } });
  const invite = async (teamId: string, by: string, role: "CAPTAIN" | "MEMBER" = "MEMBER") => (await post(`/api/games/${gameId}/teams/${teamId}/invites`, by, { role })).json().invite.token as string;
  gameId = (await post("/api/games", ck.admin, { name: "Завершённая партия", teamCount: 2 })).json().game.id as string;
  await post(`/api/games/${gameId}/generate`, ck.admin);
  team1 = (await post(`/api/games/${gameId}/teams`, ck.admin, { name: "Ковчег" })).json().team.id as string;
  team2 = (await post(`/api/games/${gameId}/teams`, ck.admin, { name: "Странники" })).json().team.id as string;
  await post(`/api/invites/${await invite(team1, ck.admin, "CAPTAIN")}/accept`, ck.cap1);
  await post(`/api/invites/${await invite(team2, ck.admin, "CAPTAIN")}/accept`, ck.cap2);
  await post(`/api/invites/${await invite(team1, ck.cap1)}/accept`, ck.m1);
  await post(`/api/games/${gameId}/deeds/import-default`, ck.admin);
  await readyForStart(app, gameId, ck.admin);
  await setGamePhase(app, gameId, ck.admin, "day");
  expect((await post(`/api/games/${gameId}/start`, ck.admin)).statusCode).toBe(200);
  m1Id = (await prisma.user.findUniqueOrThrow({ where: { nickname: nicks.m1 } })).id;
  draftId = (await post("/api/games", ck.admin, { name: "Черновик рядом", teamCount: 3 })).json().game.id as string;
}, 90_000);

afterAll(async () => {
  for (const id of [gameId, draftId]) {
    await prisma.teamEdgeTask.deleteMany({ where: { gameId: id } });
    await prisma.game.deleteMany({ where: { id } });
    await cleanupFixtures(id);
  }
  await prisma.user.deleteMany({ where: { nickname: { in: Object.values(nicks) } } });
  await app.close();
  await prisma.$disconnect();
});

describe("завершённая игра закрыта для изменений", () => {
  it("в идущей партии те же маршруты работают, как раньше", async () => {
    const created = await post(`/api/games/${gameId}/deeds`, ck.admin, deedPayload("Дело в идущей партии"));
    expect(created.statusCode, created.body).toBe(201);
    deedId = created.json().deed.id as string;
    expect((await req("PUT", `/api/games/${gameId}/deeds/${deedId}`, ck.admin, { title: "Дело в идущей партии (правка)" })).statusCode).toBe(200);
    const person = await post(`/api/games/${gameId}/deeds/${deedId}/people`, ck.admin, { name: "Сосед у реки" });
    expect(person.statusCode, person.body).toBeLessThan(300);
    expect((await post(`/api/games/${gameId}/teams/${team1}/members/${m1Id}/freeze`, ck.admin, { days: 2 })).statusCode).toBe(200);
    expect((await req("DELETE", `/api/games/${gameId}/teams/${team1}/members/${m1Id}/freeze`, ck.admin)).statusCode).toBe(200);
    // Две сдачи «Ковчега»: одну администратор принимает сейчас, другая остаётся ждать до конца игры.
    const open = await prisma.teamEdgeTask.findMany({ where: { gameId, teamId: team1, status: "OPEN", sea: false }, take: 3 });
    expect(open.length).toBeGreaterThanOrEqual(3);
    const cap1Id = (await prisma.user.findUniqueOrThrow({ where: { nickname: nicks.cap1 } })).id;
    await prisma.teamEdgeTask.updateMany({ where: { id: { in: [open[0]!.id, open[1]!.id] } }, data: { status: "SUBMITTED", takenById: cap1Id, takenAt: new Date(), submittedAt: new Date(), links: ["https://example.com/a"], note: "сделали вместе" } });
    const decided = await post(`/api/games/${gameId}/edge-tasks/${open[0]!.id}/decide`, ck.admin, { approve: true, comment: "" });
    expect(decided.statusCode, decided.body).toBe(200);
    ids.submitted = open[1]!.id;
    openTaskId = open[2]!.id;
    // Приглашение, выданное до конца игры, — им попробуют вступить после.
    inviteToken = (await post(`/api/games/${gameId}/teams/${team1}/invites`, ck.admin, { role: "MEMBER" })).json().invite.token as string;

    // Ждущие решения записи разных видов — к ним администратор обратится после конца игры.
    const deed = await prisma.deed.findFirstOrThrow({ where: { gameId } });
    const city = await prisma.mapNode.findFirstOrThrow({ where: { gameId, kind: "CITY" } });
    ids.cityKey = city.key;
    ids.quarry = (await prisma.quarryWork.create({ data: { gameId, teamId: team1, deedId: deed.id, byId: cap1Id } })).id;
    const wreck = await prisma.wreck.create({ data: { gameId, q: 0, r: 0 } });
    ids.wreckWork = (await prisma.wreckWork.create({ data: { gameId, wreckId: wreck.id, teamId: team1, userId: cap1Id } })).id;
    ids.visit = (await prisma.cityVisit.create({ data: { gameId, teamId: team1, nodeKey: city.key, bookCode: city.bookCode!, status: "SUBMITTED", dueAt: new Date(Date.now() + 3_600_000), submittedAt: new Date(), text: "съездили" } })).id;
    ids.wall = (await prisma.wallBlock.create({ data: { gameId, teamId: team1, nodeKey: city.key, bookCode: city.bookCode!, userId: cap1Id, startIdx: 0, endIdx: 4 } })).id;
    const battle = await prisma.battle.create({ data: { gameId, nodeKey: city.key, bookCode: city.bookCode!, attackerId: team1, defenderId: team2, bid: 5, status: "ATTACK", startedAt: new Date() } });
    ids.battle = battle.id;
    ids.entry = (await prisma.battleEntry.create({ data: { battleId: battle.id, side: "ATTACK", teamId: team1, userId: cap1Id, startIdx: 0, endIdx: 4 } })).id;

    // Признаки «можно сделать» в идущей партии — как раньше: капитан правит герб и говорит за команду, администратор
    // приглашает, капитан сдаёт общее дело и ведёт стену своего города; вызов не закрыт словами о конце игры.
    const gg = `/api/games/${gameId}`;
    expect((await get(`${gg}/awards/teams/${team1}`, ck.cap1)).json()).toMatchObject({ canEdit: true, canInvite: false });
    expect((await get(`${gg}/awards/teams/${team1}`, ck.admin)).json()).toMatchObject({ canInvite: true });
    expect((await get(`${gg}/peace`, ck.cap1)).json().canSpeak).toBe(true);
    expect((await get(`${gg}/my-passages`, ck.cap1)).json()).toMatchObject({ canSpeak: true, speakWhy: null });
    expect((await get(`${gg}/quarry`, ck.cap1)).json().canWork).toBe(true);
    await prisma.teamCityState.create({ data: { gameId, teamId: team1, nodeKey: city.key, orderSolved: true, capturedAt: new Date(), firstCapturedAt: new Date() } });
    const wallLive = await get(`${gg}/my-city/${city.key}/wall`, ck.cap1);
    expect(wallLive.statusCode, wallLive.body).toBe(200);
    expect(wallLive.json()).toMatchObject({ canPlan: true, canSubmitFor: true });
    expect(wallLive.json().why).not.toBe("Игра завершена: изменения закрыты");

    // Обход в идущей партии — как раньше: просроченный запрос прохода истекает, корабль тонет по сроку.
    const otherCity = await prisma.mapNode.findFirstOrThrow({ where: { gameId, kind: "CITY", NOT: { key: city.key } } });
    const liveReq = await prisma.passageRequest.create({ data: { gameId, nodeKey: otherCity.key, requesterId: team2, ownerId: team1, expiresAt: new Date(Date.now() - 60_000) } });
    const liveWreck = await prisma.wreck.create({ data: { gameId, q: 1, r: 1, sinkAt: new Date(Date.now() - 60_000) } });
    await expirePassages(gameId);
    await sinkDueWrecks(gameId);
    expect((await prisma.passageRequest.findUniqueOrThrow({ where: { id: liveReq.id } })).status).toBe("EXPIRED");
    expect((await prisma.wreck.findUniqueOrThrow({ where: { id: liveWreck.id } })).closedAt).not.toBeNull();
    // Для проверки после конца: такие же, но их срок выйдет уже в завершённой партии.
    ids.passage = (await prisma.passageRequest.create({ data: { gameId, nodeKey: otherCity.key, requesterId: team2, ownerId: team1, expiresAt: new Date(Date.now() + 1500) } })).id;
    ids.wreck = (await prisma.wreck.create({ data: { gameId, q: 2, r: 2, sinkAt: new Date(Date.now() + 1500) } })).id;

    // Проверка не ходит в базу на каждое действие (владелец 03.12: игра тормозит): статус идущей партии — из памяти.
    expect(await gameClosed(gameId)).toBe(false);
    const reads = statusReads.n;
    expect((await req("PUT", `/api/games/${gameId}/deeds/${deedId}`, ck.admin, { title: "Дело в идущей партии (ещё правка)" })).statusCode).toBe(200);
    expect(await gameClosed(gameId)).toBe(false);
    expect(statusReads.n).toBe(reads);

    const fin = await post(`/api/games/${gameId}/finish`, ck.admin);
    expect(fin.statusCode, fin.body).toBe(200);
    expect((await prisma.game.findUniqueOrThrow({ where: { id: gameId } })).status).toBe("FINISHED");
    // Конец игры отмечен в памяти сразу: окна, в котором проверка ещё считает партию идущей, нет.
    const readsAfter = statusReads.n;
    expect(await gameClosed(gameId)).toBe(true);
    expect(statusReads.n).toBe(readsAfter);
  }, 60_000);

  it("каждое изменение администратора, администратора платформы и участников — 409 finished, база не меняется", async () => {
    // Люди у дела стёрты концом игры (purgePeople): строка, будто она осталась, — проверить, что «убрать» её не тронет.
    personId = (await prisma.deedPerson.create({ data: { gameId, deedId, name: "Сосед у реки" } })).id;
    const before = await snapshot();
    const g = `/api/games/${gameId}`;
    const calls: Array<[string, Promise<{ statusCode: number; json: () => { error?: string; message?: string } }>]> = [];
    const add = (name: string, p: ReturnType<typeof req>) => calls.push([name, p]);
    // Администратор игры.
    add("дело: добавить", post(`${g}/deeds`, ck.admin, deedPayload("Дело после конца")));
    add("дело: править", req("PUT", `${g}/deeds/${deedId}`, ck.admin, { title: "Правка после конца" }));
    add("дело: удалить", req("DELETE", `${g}/deeds/${deedId}`, ck.admin));
    add("дело: люди — добавить", post(`${g}/deeds/${deedId}/people`, ck.admin, { name: "Ещё сосед" }));
    add("дело: люди — убрать", req("DELETE", `${g}/deeds/${deedId}/people/${personId}`, ck.admin));
    add("стандартный набор дел", post(`${g}/deeds/import-default`, ck.admin, { mode: "add" }));
    add("команда: создать", post(`${g}/teams`, ck.admin, { name: "Новая" }));
    add("приглашение", post(`${g}/teams/${team1}/invites`, ck.admin, { role: "MEMBER" }));
    add("роль участника", req("PATCH", `${g}/teams/${team1}/members/${m1Id}`, ck.admin, { gameRole: "PROPHET" }));
    add("перевод участника", post(`${g}/teams/${team1}/members/${m1Id}/move`, ck.admin, { toTeamId: team2 }));
    add("заморозка", post(`${g}/teams/${team1}/members/${m1Id}/freeze`, ck.admin, { days: 3 }));
    add("снятие заморозки", req("DELETE", `${g}/teams/${team1}/members/${m1Id}/freeze`, ck.admin));
    add("убрать участника", req("DELETE", `${g}/teams/${team1}/members/${m1Id}`, ck.admin));
    add("штраф", post(`${g}/teams/${team1}/penalty`, ck.admin));
    add("сдача дела: решить", post(`${g}/edge-tasks/${ids.submitted}/decide`, ck.admin, { approve: true, comment: "" }));
    add("сдачи дел: решить пачкой", post(`${g}/edge-tasks/decide-batch`, ck.admin, { ids: [ids.submitted], approve: true }));
    add("каменоломня: решить", post(`${g}/quarry/works/${ids.quarry}/decide`, ck.admin, { approve: true }));
    add("корабль: решить", post(`${g}/wrecks/works/${ids.wreckWork}/decide`, ck.admin, { approve: true }));
    add("визит: решить", post(`${g}/visits/${ids.visit}/decide`, ck.admin, { approve: true }));
    add("стена: решить", post(`${g}/walls/${ids.wall}/decide`, ck.admin, { approve: true }));
    add("вызов: решить запись", post(`${g}/battles/${ids.battle}/entries/${ids.entry}/decide`, ck.admin, { approve: true }));
    add("вызов: «Время вышло»", post(`${g}/battles/${ids.battle}/expire`, ck.admin));
    add("город: присвоить", post(`${g}/cities/${ids.cityKey}/assign`, ck.admin, { teamId: team1 }));
    add("настройки игры", req("PATCH", g, ck.admin, { name: "Другое название" }));
    add("адресат", post(`${g}/recipients`, ck.admin, { label: "семья у моря", kind: "FAMILY" }));
    // Администратор платформы (не администратор этой игры).
    add("суперадмин: дело добавить", post(`${g}/deeds`, ck.sup, deedPayload("Дело суперадмина")));
    // Участники.
    add("участник: взять дело", post(`${g}/edge-tasks/${openTaskId}/take`, ck.cap1));
    add("участник: метка на карте", post(`${g}/my-map/marks`, ck.cap1, { q: 0, r: 0 }));
    add("участник: предложить мир", post(`${g}/peace`, ck.cap1, { toTeamId: team2, days: 3 }));
    add("участник: герб команды", req("PUT", `${g}/teams/${team1}/avatar`, ck.cap1, { avatarId: "g02" }));
    add("участник: черновик города", req("PUT", `${g}/my-city/${ids.cityKey}/draft`, ck.cap1, { ids: [] }));
    const results = await Promise.all(calls.map(async ([name, p]) => { const r = await p; return { name, status: r.statusCode, error: r.json().error, message: r.json().message }; }));
    const wrong = results.filter((r) => r.status !== 409 || r.error !== "finished");
    expect(wrong, JSON.stringify(wrong, null, 1)).toEqual([]);
    expect(results[0]!.message).toBe("Игра завершена: изменения закрыты");
    // Вступить по приглашению, выданному до конца, нельзя: путь без id игры.
    const join = await post(`/api/invites/${inviteToken}/accept`, ck.newbie);
    expect(join.statusCode).toBe(409);
    expect(join.json().error).toBe("finished");
    expect(await snapshot()).toEqual(before);
  }, 60_000);

  it("чтение открыто: карта участника, итоги, книга сезона, карта команды и игра у администратора", async () => {
    expect((await get(`/api/games/${gameId}/my-map`, ck.cap1)).statusCode).toBe(200);
    const st = await get(`/api/games/${gameId}/standings`, ck.cap2);
    expect(st.statusCode).toBe(200);
    expect(st.json().status).toBe("FINISHED");
    expect((await get(`/api/games/${gameId}/season-book`, ck.cap1)).statusCode).toBe(200);
    expect((await get(`/api/games/${gameId}/teams/${team1}/map`, ck.admin)).statusCode).toBe(200);
    expect((await get(`/api/games/${gameId}`, ck.admin)).statusCode).toBe(200);
    expect((await get(`/api/games/${gameId}/submissions`, ck.admin)).statusCode).toBe(200);
  });

  it("открыто и после конца: список администраторов, переименование команды (решение 22.09), отметка «прочитано», поддержка", async () => {
    expect((await post(`/api/games/${gameId}/admin-invites`, ck.admin)).statusCode).toBe(201);
    const renamed = await req("PATCH", `/api/games/${gameId}/teams/${team1}`, ck.admin, { name: "Ковчег-победитель" });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect((await post(`/api/games/${gameId}/attention/seen`, ck.cap1, { kind: "arrival", refId: "x1" })).statusCode).toBe(200);
    // Обращение в поддержку — письмо платформе (ответ главной сессии 03.12).
    const support = await post(`/api/games/${gameId}/support`, ck.cap1, { message: "Вопрос после конца игры" });
    expect(support.statusCode, support.body).toBe(201);
  });

  it("признаки «можно сделать» в ответах чтения ложные: кнопок, которые ответят отказом, на экране нет", async () => {
    const g = `/api/games/${gameId}`;
    const team = await get(`${g}/awards/teams/${team1}`, ck.cap1);
    expect(team.statusCode).toBe(200);
    expect(team.json()).toMatchObject({ canEdit: false, canInvite: false });
    expect((await get(`${g}/awards/teams/${team1}`, ck.admin)).json()).toMatchObject({ canEdit: false, canInvite: false });
    const peace = await get(`${g}/peace`, ck.cap1);
    expect(peace.statusCode).toBe(200);
    expect(peace.json().canSpeak).toBe(false);
    expect((peace.json().teams as Array<{ breakable: boolean }>).every((t) => !t.breakable)).toBe(true);
    const passages = await get(`${g}/my-passages`, ck.cap1);
    expect(passages.json()).toMatchObject({ canSpeak: false, speakWhy: "Игра завершена: изменения закрыты" });
    expect((await get(`${g}/quarry`, ck.cap1)).json().canWork).toBe(false);
    expect((await get(`${g}/my-trades`, ck.cap1)).json().canTrade).toBe(false);
    // Свой город «Ковчега» — стена; город «Странников», до которого «Ковчег» дошёл, — вызов и осада.
    const wall = await get(`${g}/my-city/${ids.cityKey}/wall`, ck.cap1);
    expect(wall.statusCode, wall.body).toBe(200);
    expect(wall.json()).toMatchObject({ canPlan: false, canSubmitFor: false, canBuild: false, canCargo: false, why: "Игра завершена: изменения закрыты" });
    const other = await prisma.mapNode.findFirstOrThrow({ where: { gameId, kind: "CITY", NOT: { key: ids.cityKey } }, orderBy: { key: "desc" } });
    await prisma.teamCityState.create({ data: { gameId, teamId: team2, nodeKey: other.key, orderSolved: true, capturedAt: new Date(), firstCapturedAt: new Date() } });
    await prisma.teamNodeState.createMany({ data: [{ teamId: team1, nodeKey: other.key }], skipDuplicates: true });
    const war = await get(`${g}/my-city/${other.key}/war`, ck.cap1);
    expect(war.statusCode, war.body).toBe(200);
    expect(war.json()).toMatchObject({ canDeclare: false, reason: "Игра завершена: изменения закрыты", siege: { canDeclare: false, reason: "Игра завершена: изменения закрыты" } });
  });

  it("обход не меняет завершённую партию: визит, мир, запрос прохода и корабль с вышедшим сроком не тронуты", async () => {
    const city = await prisma.mapNode.findFirstOrThrow({ where: { gameId, kind: "CITY", NOT: { key: ids.cityKey } }, orderBy: { key: "asc" } });
    await prisma.teamCityState.create({ data: { gameId, teamId: team2, nodeKey: city.key, orderSolved: true, capturedAt: new Date(), firstCapturedAt: new Date() } });
    const visit = await prisma.cityVisit.create({ data: { gameId, teamId: team2, nodeKey: city.key, bookCode: city.bookCode!, dueAt: new Date(Date.now() - 60_000) } });
    const peace = await prisma.peace.create({ data: { gameId, fromId: team1, toId: team2, status: "ACTIVE", days: 1, until: new Date(Date.now() - 60_000) } });
    await new Promise((r) => setTimeout(r, 1600));
    await expireVisits(gameId);
    await expirePeaces(gameId);
    await expirePassages(gameId);
    await sinkDueWrecks(gameId);
    expect((await prisma.passageRequest.findUniqueOrThrow({ where: { id: ids.passage } })).status).toBe("PENDING");
    expect((await prisma.wreck.findUniqueOrThrow({ where: { id: ids.wreck } })).closedAt).toBeNull();
    expect((await prisma.cityVisit.findUniqueOrThrow({ where: { id: visit.id } })).status).toBe("PENDING");
    expect((await prisma.teamCityState.findUniqueOrThrow({ where: { teamId_nodeKey: { teamId: team2, nodeKey: city.key } } })).capturedAt).not.toBeNull();
    expect((await prisma.peace.findUniqueOrThrow({ where: { id: peace.id } })).status).toBe("ACTIVE");
  });

  it("удалить завершённую игру можно; удалённая закрыта так же, а участнику видна", async () => {
    expect((await req("DELETE", `/api/games/${gameId}`, ck.admin)).statusCode).toBe(204);
    expect((await prisma.game.findUniqueOrThrow({ where: { id: gameId } })).deletedAt).not.toBeNull();
    const r = await post(`/api/games/${gameId}/deeds`, ck.admin, deedPayload("Дело в удалённой"));
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe("finished");
    expect((await get(`/api/games/${gameId}/my-map`, ck.cap1)).statusCode).toBe(200);
  });

  it("черновик — без изменений: команда, дело и настройки меняются", async () => {
    expect((await post(`/api/games/${draftId}/teams`, ck.admin, { name: "Первая" })).statusCode).toBe(201);
    expect((await post(`/api/games/${draftId}/deeds`, ck.admin, deedPayload("Дело черновика"))).statusCode).toBe(201);
    expect((await req("PATCH", `/api/games/${draftId}`, ck.admin, { name: "Черновик переименован" })).statusCode).toBe(200);
  });
});
