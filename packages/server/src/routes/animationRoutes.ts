import type { FastifyInstance } from 'fastify';
import type { SceneAnimationsDTO } from '@hbm/protocol';
import { bindNodeProperties } from '@hbm/scene';
import type { GameService } from '../game/GameService';
import { HttpError, requireInt, requireString } from '../http/HttpError';

type Query = Record<string, string | undefined>;

export function registerAnimationRoutes(app: FastifyInstance, game: GameService): void {
  /** Clip headers and collections from the scene's .ANM, with the objects naming each collection. */
  app.get<{ Querystring: Query }>('/api/scene/animations', async (req): Promise<SceneAnimationsDTO> => {
    const id = requireString(req.query, 'scene');
    const schemas = await game.schemas();
    return game.withScene(id, async (scene) => {
      const anm = await scene.archive.anm();
      if (!anm) throw new HttpError(404, `${id} has no animations`);

      // Characters name their collection in a resource-name property (ZLNKOBJ's, after m_lVariantId).
      const users = new Map<string, number[]>();
      if (schemas) {
        const [graph, prp] = await Promise.all([scene.graph(), scene.archive.prp()]);
        for (const node of graph.nodes) {
          if (!node.meshRoot || !node.className) continue;
          const props = bindNodeProperties(prp, node.index, node.className, schemas);
          for (const p of props?.node.bound?.properties ?? []) {
            if (typeof p.value === 'string' && p.value.startsWith('anmcol:')) users.set(p.value, [...(users.get(p.value) ?? []), node.index]);
          }
        }
      }

      return {
        collections: anm.collections.map((name) => ({ name, users: users.get(name) ?? [] })),
        boneNames: anm.boneNames,
        poseNames: anm.poseNames,
        clips: anm.clips.map(({ index, name, frames, fps, mask, states, blendFrames, hasPoseOffset, boneIds }) => ({
          index,
          name,
          frames,
          fps,
          mask,
          states,
          blendFrames,
          hasPoseOffset,
          boneIds,
        })),
        problems: anm.problems,
      };
    });
  });

  /**
   * One of a clip's streams ("quats", "state" or "pose"), from its start to the next stream in the
   * file, for decoding in the browser (the whole .ANM is about 4 MB).
   */
  app.get<{ Querystring: Query }>('/api/scene/animation/stream', async (req, reply) => {
    const id = requireString(req.query, 'scene');
    const index = requireInt(req.query, 'clip');
    const tracks = { state: 'human state', pose: 'facial poses', quats: 'bone rotations' } as const;
    const track = req.query.track === 'state' || req.query.track === 'pose' ? req.query.track : 'quats';
    const bytes = await game.withScene(id, async (scene) => {
      const anm = await scene.archive.anm();
      const clip = anm?.clips[index];
      if (!anm || !clip) throw new HttpError(404, `${id} has no clip ${index}`);
      const start = track === 'state' ? clip.stateData : track === 'pose' ? clip.poseData : clip.quatData;
      if (start === null) throw new HttpError(404, `clip ${index} has no ${tracks[track]}`);
      const starts = anm.clips.flatMap((c) => [c.stateData, c.quatData, c.groundData, c.poseData]).filter((s): s is number => s !== null);
      const end = Math.min(anm.dataEnd, ...starts.filter((s) => s > start));
      return (await scene.archive.memberBytes('anm')).slice(start, end);
    });
    return reply.type('application/octet-stream').send(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
}
