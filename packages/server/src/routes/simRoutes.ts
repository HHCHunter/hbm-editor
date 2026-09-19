import type { FastifyInstance } from 'fastify';
import { buildSimSeed } from '@hbm/sim/seed';
import type { SimSeed } from '@hbm/sim';
import type { GameService } from '../game/GameService';
import { requireString } from '../http/HttpError';

type Query = Record<string, string | undefined>;

export function registerSimRoutes(app: FastifyInstance, game: GameService): void {
  /** The scene's state right after loading, for the editor's simulation to start from. */
  app.get<{ Querystring: Query }>('/api/scene/sim', async (req): Promise<SimSeed> => {
    const id = requireString(req.query, 'scene');
    const [registry, schemas] = await Promise.all([game.classRegistry(), game.schemas()]);
    return game.withScene(id, async (scene) => {
      const [graph, gms, buf, prp, prm] = await Promise.all([
        scene.graph(),
        scene.archive.gms(),
        scene.archive.buf(),
        scene.archive.prp(),
        scene.archive.prm(),
      ]);
      return buildSimSeed({ scene: id, graph, gms, buf, prp, prm, registry, schemas });
    });
  });
}
