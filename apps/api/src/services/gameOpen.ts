import type { FastifyReply, FastifyRequest } from "fastify";
import { prisma } from "../db.js";
import { err } from "./i18n.js";

/**
 * Завершённая игра закрыта для изменений (решение владельца 03.12: «У админа почему-то после завершения игры можно
 * добавлять дела в этой сессии, которая уже завершена и так далее. Проверить, чтобы админ уже больше ничего не мог там
 * добавлять. Потому что игра завершена.»). В партии FINISHED (и удалённой администратором) ничего нельзя создавать и
 * менять — ни администратору, ни администратору платформы, ни участникам: 409 `finished`. Чтение открыто как прежде.
 *
 * Проверка одна на все изменяющие маршруты партии (`/api/games/:id…`, методы кроме GET) — хук `closedGameGuard`
 * в app.ts, а не строка в каждом маршруте: новый маршрут партии закрыт сам. Открытым остаётся только список ниже.
 */
export const FINISHED_MESSAGE = "Игра завершена: изменения закрыты";

/** Что можно и в завершённой партии: «МЕТОД путь маршрута». */
export const OPEN_AFTER_FINISH: ReadonlySet<string> = new Set([
  // Удалить завершённую игру у администраторов (решение владельца 03.11: у участников она остаётся).
  "DELETE /api/games/:id",
  // Список администраторов партии: доступ к просмотру завершённой игры.
  "POST /api/games/:id/admins",
  "POST /api/games/:id/admin-invites",
  "DELETE /api/games/:id/admins/:userId",
  // Переименование команды — решение владельца 22.09: «в любом статусе игры».
  "PATCH /api/games/:id/teams/:teamId",
  // Личная отметка участника «прочитано» в «Внимании» — не содержимое партии.
  "POST /api/games/:id/attention/seen",
]);

/** Партия завершена или удалена (удалить можно только завершённую). Несуществующая — не «закрыта»: 404 даст маршрут. */
export async function gameClosed(gameId: string): Promise<boolean> {
  const g = await prisma.game.findUnique({ where: { id: gameId }, select: { status: true, deletedAt: true } });
  return g != null && (g.status === "FINISHED" || g.deletedAt != null);
}

/** Ответ 409 `finished`, если партия закрыта. true — ответ уже отправлен, маршрут дальше не идёт. */
export async function refuseClosedGame(request: FastifyRequest, reply: FastifyReply, gameId: string): Promise<boolean> {
  if (!(await gameClosed(gameId))) return false;
  await reply.code(409).send({ error: "finished", message: err(request, FINISHED_MESSAGE) });
  return true;
}

/** Хук всего приложения: изменяющий запрос к маршруту партии в завершённой игре не доходит до обработчика. */
export async function closedGameGuard(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
  // Без входа отвечает сам маршрут (401), как раньше.
  if (!request.user) return;
  const url = request.routeOptions?.url ?? "";
  if (url !== "/api/games/:id" && !url.startsWith("/api/games/:id/")) return;
  if (OPEN_AFTER_FINISH.has(`${request.method} ${url}`)) return;
  const id = (request.params as { id?: string } | undefined)?.id;
  if (!id) return;
  if (await refuseClosedGame(request, reply, id)) return reply;
}
