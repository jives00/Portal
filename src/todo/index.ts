import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { TodoStore } from './store';

/**
 * The ToDo tab. Routes under `/api/todo`:
 *   GET    /api/todo?since=<rev>    lists + items (changed since `rev`, tombstones included)
 *   GET    /api/todo/tags           tags in use, with counts
 *   POST   /api/todo/lists          PATCH|DELETE /api/todo/lists/:id
 *   POST   /api/todo/items          PATCH|DELETE /api/todo/items/:id
 * The web page and a later Android app use the same routes.
 */
export interface TodoOptions {
  dataDir: string;
  log: { info: (m: string) => void; warn: (m: string) => void };
}

export function todo(app: FastifyInstance, opts: TodoOptions) {
  const store = new TodoStore(path.join(opts.dataDir, 'todo.json'), opts.log);
  const maintain = () => {
    try {
      store.sweep();
      store.backup(path.join(opts.dataDir, 'todo-backups'));
    } catch (err) {
      opts.log.warn(`ToDo maintenance failed: ${(err as Error).message}`);
    }
  };
  maintain();
  const timer = setInterval(maintain, 3600e3);
  timer.unref();

  app.get<{ Querystring: { since?: string } }>('/api/todo', async (req, reply) => {
    const raw = req.query.since;
    const since = raw === undefined || raw === '' ? undefined : Number(raw);
    if (since !== undefined && !Number.isInteger(since)) return reply.status(400).send({ error: 'since must be a whole number' });
    return store.get(since);
  });
  app.get('/api/todo/tags', async () => ({ tags: store.tags() }));

  app.post('/api/todo/lists', async (req) => store.addList(req.body));
  app.patch<{ Params: { id: string } }>('/api/todo/lists/:id', async (req) => store.patchList(req.params.id, req.body));
  app.delete<{ Params: { id: string } }>('/api/todo/lists/:id', async (req, reply) =>
    store.removeList(req.params.id) ? { ok: true } : reply.status(404).send({ error: 'No such list' }));

  app.post('/api/todo/items', async (req) => store.addItem(req.body));
  app.patch<{ Params: { id: string } }>('/api/todo/items/:id', async (req) => store.patchItem(req.params.id, req.body));
  app.delete<{ Params: { id: string } }>('/api/todo/items/:id', async (req, reply) =>
    store.removeItem(req.params.id) ? { ok: true } : reply.status(404).send({ error: 'No such item' }));
}
