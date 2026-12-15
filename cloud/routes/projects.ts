import type { FastifyPluginAsync } from 'fastify'
import type { CloudDeps } from '../app.ts'

/** The project the token belongs to. The desktop app calls this to verify a token. */
export const projectRoutes: FastifyPluginAsync<CloudDeps> = async (app) => {
  app.get('/project', async (req) => req.project)
}
