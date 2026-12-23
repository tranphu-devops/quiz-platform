import Fastify from 'fastify'
import cors from '@fastify/cors'
import multipart from '@fastify/multipart'
import rateLimit from '@fastify/rate-limit'
import generateRoutes, { failInterruptedJobs, refundInterruptedJobs } from './routes/generate.js'
import { pool } from './db.js'
import { isInternalRequest } from './lib/internalKey.js'

const fastify = Fastify({ logger: true, trustProxy: true })

await fastify.register(cors, { origin: true })
await fastify.register(multipart, { limits: { fileSize: 20 * 1024 * 1024, files: 1 } })
await fastify.register(rateLimit, {
  max: 300,
  timeWindow: '1 minute',
  allowList: isInternalRequest,
  errorResponseBuilder: (req, context) => ({
    statusCode: 429,
    error: 'Too Many Requests',
    message: `Quá nhiều yêu cầu, thử lại sau ${context.after}`
  })
})

fastify.get('/health', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async () => {
  let db = { ok: false }
  try {
    await pool.query('SELECT 1')
    db = { ok: true }
  } catch (err) {
    db = { ok: false, error: err.message }
  }
  return {
    status: 'ok',
    service: 'generator-service',
    timestamp: new Date().toISOString(),
    db,
    pool: { totalCount: pool.totalCount, idleCount: pool.idleCount, waitingCount: pool.waitingCount }
  }
})

fastify.register(generateRoutes)

try {
  await failInterruptedJobs(fastify.log)
  await fastify.listen({ port: Number(process.env.PORT) || 3006, host: '0.0.0.0' })
} catch (err) {
  fastify.log.error(err)
  process.exit(1)
}

// Keep trying until every interrupted job has its credits back.
async function settleRefunds() {
  const owed = await refundInterruptedJobs(fastify.log).catch((err) => {
    fastify.log.error(err)
    return 1
  })
  if (owed > 0) setTimeout(settleRefunds, 60_000)
}
settleRefunds()
