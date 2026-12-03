import { describe, expect, it, vi } from "vitest";

/**
 * Общие чтения (жалоба владельца 03.12: одно «Принять» в «Проверке» давало 40 запросов, по пять одинаковых): одинаковое
 * чтение, начатое после последней перемены, отдаётся всем, кто просит то же; после своего действия или события сервера —
 * только новый запрос.
 */
const g = globalThis as unknown as { window?: unknown; document?: unknown; fetch?: unknown };
g.window = { localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {}, key: () => null, length: 0, clear: () => {} }, addEventListener: () => {} };
g.document = { addEventListener: () => {}, visibilityState: "visible" };
let sent = 0;
g.fetch = vi.fn(async () => { sent++; const n = sent; await new Promise((r) => setTimeout(r, 5)); return new Response(JSON.stringify({ n }), { status: 200 }); });
const { api, apiReady, markChange } = await import("./api");

describe("общие чтения", () => {
  it("второе такое же чтение берёт идущий ответ, пока перемен не было", async () => {
    sent = 0;
    const [a, b] = await Promise.all([apiReady<{ n: number }>("/api/x", { share: true }), apiReady<{ n: number }>("/api/x", { share: true })]);
    expect(sent).toBe(1);
    expect(a).toBe(b);
    // Только что пришедший ответ тоже годится (2 с), пока перемен не было.
    await apiReady("/api/x", { share: true });
    expect(sent).toBe(1);
  });
  it("после события сервера — новый запрос", async () => {
    sent = 0;
    const first = apiReady<{ n: number }>("/api/y", { share: true });
    markChange();
    const second = apiReady<{ n: number }>("/api/y", { share: true });
    expect((await first).n).not.toBe((await second).n);
    expect(sent).toBe(2);
  });
  it("после своего действия — новый запрос, даже если прежний ещё в пути", async () => {
    sent = 0;
    const first = apiReady("/api/z", { share: true });
    await api("/api/act", { method: "POST", body: "{}" });
    await apiReady("/api/z", { share: true });
    await first;
    expect(sent).toBe(3);
  });
  it("без share поведение прежнее: каждый раз свой запрос", async () => {
    sent = 0;
    await Promise.all([apiReady("/api/w"), apiReady("/api/w")]);
    expect(sent).toBe(2);
  });
});
