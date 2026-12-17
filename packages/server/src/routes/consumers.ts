import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { IndexRejected, MAX_INDEX_BYTES, acceptIndex, summarize, type ConsumerStore } from "../lib/consumers.js";

export interface ConsumerRouteDeps {
  store: ConsumerStore;
  /** Sets `req.teamId`, or replies 401. */
  authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  /**
   * Whether the team may register a repository: `exists` is true when the
   * upload replaces an index already registered (no new slot needed).
   */
  mayWrite: (teamId: string, exists: boolean) => Promise<{ allowed: true } | { allowed: false; status: number; body: unknown }>;
}

/**
 * Cross-repository impact, Cloud side: register consuming repositories by
 * uploading their index, and let Cloud CI check a backend change against all
 * of them. Meant to be called from the consuming repository's CI on every push
 * (`schema-watch index --upload`), which is what keeps the stored index
 * current without anyone wiring files between pipelines.
 */
export function createConsumerRoutes(deps: ConsumerRouteDeps) {
  return async function consumerRoutes(app: FastifyInstance): Promise<void> {
    app.addHook("preHandler", deps.authenticate);

    app.get("/", async (req, reply) => reply.send({ repos: await deps.store.list(req.teamId!) }));

    app.put<{ Params: { name: string } }>("/:name/index", { bodyLimit: MAX_INDEX_BYTES }, async (req, reply) => {
      const teamId = req.teamId!;
      const name = req.params.name;

      let index;
      try {
        index = acceptIndex(name, req.body);
      } catch (err) {
        if (err instanceof IndexRejected) return reply.code(400).send({ error: err.message });
        throw err;
      }

      const replacing = await deps.store.exists(teamId, name);
      const verdict = await deps.mayWrite(teamId, replacing);
      if (!verdict.allowed) return reply.code(verdict.status).send(verdict.body);

      await deps.store.save(teamId, name, index);
      return reply.code(replacing ? 200 : 201).send({ repo: name, replaced: replacing, ...summarize(index) });
    });

    app.delete<{ Params: { name: string } }>("/:name", async (req, reply) => {
      const removed = await deps.store.remove(req.teamId!, req.params.name);
      return removed ? reply.code(204).send() : reply.code(404).send({ error: "repository not found" });
    });
  };
}
