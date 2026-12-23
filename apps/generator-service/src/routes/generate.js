import { pool } from '../db.js'
import { verifyAuth } from '../middleware/auth.js'
import { encryptKey, decryptKey, keyPrefix } from '../lib/keyCrypto.js'
import { extractDocxText } from '../lib/docParse.js'
import { buildDocumentBlock, generateExam, DEFAULT_MODEL, PDF_ENGINES, DEFAULT_PDF_ENGINE, PRE_EXTRACTED_PDF_ENGINES } from '../lib/llm.js'
import { scrapePdfToMarkdown, isFirecrawlConfigured } from '../lib/firecrawl.js'
import { putTempDoc, deleteTempDoc, isDocHostConfigured } from '../lib/docHost.js'
import { notify } from '../lib/notify.js'

const EXAM_SERVICE_URL = process.env.EXAM_SERVICE_URL
const USER_SERVICE_URL = process.env.USER_SERVICE_URL

const MIME_TYPES = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'text/plain': 'txt'
}

// Loose shape check for a free-typed OpenRouter model slug (own-key mode has
// no allowlist — it's the teacher's own key/cost). Just enough to catch
// empty/garbage input before it reaches OpenRouter as a 400.
function isPlausibleModelSlug(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length < 100 && value.includes('/')
}

async function getAdminSettings(keys) {
  const { rows } = await pool.query(
    'SELECT key, value FROM quiz_users.admin_settings WHERE key = ANY($1)',
    [keys]
  )
  return Object.fromEntries(rows.map(r => [r.key, r.value]))
}

// Bulk imports (POST /exams/:id/questions per question) can outrun
// exam-service's per-route rate limit on bursty jobs — retry the single
// request on 429 using its Retry-After header instead of failing the whole
// job partway through.
const IMPORT_MAX_RETRIES = 4

// The `firecrawl` PDF engine converts the document to markdown before the LLM
// call instead of letting OpenRouter's file-parser plugin do it. Firecrawl
// only accepts a URL, so the PDF is uploaded privately, scraped via a
// short-lived signed URL, and deleted immediately — the object is never
// public and the URL expires on its own if cleanup fails. Returns the
// extracted markdown; the caller passes it as `extractedText`, which routes
// buildDocumentBlock down the plain-text path.
async function extractPdfViaFirecrawl(buffer, maxPages) {
  const { url, key } = await putTempDoc(buffer)
  try {
    return await scrapePdfToMarkdown({ url, maxPages })
  } finally {
    await deleteTempDoc(key)
  }
}

async function fetchWithRetry(url, options) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, options)
    if (res.status !== 429 || attempt >= IMPORT_MAX_RETRIES) return res
    const retryAfterSecs = Number(res.headers.get('retry-after')) || 2
    await new Promise(resolve => setTimeout(resolve, retryAfterSecs * 1000))
  }
}

// Job starts as 'processing' (completed_at NULL) so POST /generate can
// respond immediately and the frontend polls GET /generate/jobs/:id for the
// outcome — see finalizeJob(). This sidesteps the 524 a slow LLM call would
// otherwise trigger at Cloudflare's own edge timeout (~100s, independent of
// and shorter than Nginx's 180s proxy_read_timeout — not configurable without
// an Enterprise plan), since the HTTP response no longer waits on the LLM.
// A restart mid-generation kills the work; failInterruptedJobs() closes those
// jobs at the next startup and refundInterruptedJobs() returns the credits.
async function createProcessingJob(fields) {
  const { rows } = await pool.query(
    `INSERT INTO generation_jobs
      (user_id, status, key_source, model, source_filename, source_file_type, credits_charged)
     VALUES ($1, 'processing', $2, $3, $4, $5, $6)
     RETURNING *`,
    [fields.userId, fields.keySource, fields.model, fields.filename, fields.fileType, fields.creditsCharged ?? null]
  )
  return rows[0]
}

async function finalizeJob(jobId, fields) {
  await pool.query(
    `UPDATE generation_jobs
     SET status = $2, question_count = $3, exam_id = $4, error_message = $5, error_detail = $6, completed_at = NOW()
     WHERE id = $1`,
    [
      jobId, fields.status, fields.questionCount ?? null, fields.examId ?? null,
      fields.errorMessage ?? null, fields.errorDetail ? JSON.stringify(fields.errorDetail) : null
    ]
  )
}

// Gives back what a platform-key generation charged when it produced nothing.
// Never throws: it runs on failure paths that must still finish.
async function refundCredits(userId, amount, log) {
  if (!amount) return false
  try {
    const res = await fetch(`${USER_SERVICE_URL}/internal/credits/refund`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-internal-key': process.env.INTERNAL_API_KEY },
      body: JSON.stringify({ user_id: userId, amount })
    })
    if (res.ok) return true
    log.error({ userId, amount, status: res.status }, 'credit refund failed')
  } catch (err) {
    log.error({ err, userId, amount }, 'credit refund failed')
  }
  return false
}

// Every job still 'processing' at startup belonged to a process that is gone.
// Call before listening, so no job of this process can be caught by it.
// ponytail: assumes a single instance; needs a heartbeat column if scaled out.
export async function failInterruptedJobs(log) {
  const { rowCount } = await pool.query(
    `UPDATE generation_jobs
     SET status = 'failed', completed_at = NOW(),
         error_message = 'Hệ thống khởi động lại khi đang tạo đề. Vui lòng thử lại.',
         error_detail = jsonb_build_object('source', 'generator-service', 'reason', 'interrupted', 'credits_refunded', false)
     WHERE status = 'processing'`
  )
  if (rowCount > 0) log.warn({ count: rowCount }, 'closed generation jobs interrupted by a restart')
}

// Refunds interrupted jobs not refunded yet. Returns how many are still owed
// (user-service may be starting up too), so the caller can try again.
export async function refundInterruptedJobs(log) {
  const { rows } = await pool.query(
    `SELECT id, user_id, credits_charged FROM generation_jobs
     WHERE status = 'failed' AND credits_charged > 0
       AND error_detail @> '{"reason": "interrupted", "credits_refunded": false}'`
  )
  let owed = 0
  for (const job of rows) {
    if (!await refundCredits(job.user_id, job.credits_charged, log)) { owed++; continue }
    await pool.query(
      `UPDATE generation_jobs SET error_detail = error_detail || '{"credits_refunded": true}' WHERE id = $1`,
      [job.id]
    )
  }
  return owed
}

async function importExam(authHeader, { title, description, tags, questions }, creditCost, language) {
  // exam-service's POST /exams inserts credit_cost as-given rather than
  // falling back to its own DEFAULT when the field is omitted — an explicit
  // NULL still violates the column's NOT NULL constraint. Since our Teacher
  // API contract treats credit_cost as optional ("null = admin default"),
  // we resolve that default ourselves and always send a concrete value.
  const examRes = await fetchWithRetry(`${EXAM_SERVICE_URL}/exams`, {
    method: 'POST',
    headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, description, tags, credit_cost: creditCost, language })
  })
  if (!examRes.ok) {
    const err = await examRes.json().catch(() => ({}))
    throw Object.assign(new Error(err.error ?? `Tạo đề thi thất bại (${examRes.status})`), {
      detail: { source: 'exam-service', step: 'create_exam', http_status: examRes.status, message: err.error }
    })
  }
  const exam = await examRes.json()

  for (const [index, q] of questions.entries()) {
    const qRes = await fetchWithRetry(`${EXAM_SERVICE_URL}/exams/${exam.id}/questions`, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify(q)
    })
    if (!qRes.ok) {
      // Don't leave a half-imported draft behind (the credits are refunded).
      await fetch(`${EXAM_SERVICE_URL}/exams/${exam.id}`, { method: 'DELETE', headers: { Authorization: authHeader } }).catch(() => {})
      const err = await qRes.json().catch(() => ({}))
      throw Object.assign(new Error(err.error ?? `Thêm câu hỏi thất bại (${qRes.status})`), {
        detail: {
          source: 'exam-service', step: 'create_question', http_status: qRes.status,
          message: err.error, question_index: index, exam_id: exam.id
        }
      })
    }
  }

  return exam.id
}

export default async function generateRoutes(fastify) {
  fastify.addHook('preHandler', async (req, reply) => {
    if (req.url === '/health') return
    await verifyAuth(req, reply)
    if (reply.sent) return
    if (req.ability.cannot('manage', 'Generation')) {
      return reply.status(403).send({ error: 'Chỉ teacher/admin mới dùng được tính năng này', statusCode: 403 })
    }
  })

  // ── BYO LLM key management ──────────────────────────────────────────────

  fastify.post('/generate/keys', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { api_key } = req.body ?? {}
    if (!api_key || typeof api_key !== 'string' || api_key.trim().length < 10) {
      return reply.status(400).send({ error: 'api_key required', statusCode: 400 })
    }
    try {
      const trimmed = api_key.trim()
      const { rows } = await pool.query(
        `INSERT INTO llm_keys (user_id, provider, encrypted_key, key_prefix, scope)
         VALUES ($1, 'openrouter', $2, $3, 'user') RETURNING id, provider, key_prefix, created_at`,
        [req.user.id, encryptKey(trimmed), keyPrefix(trimmed)]
      )
      return reply.status(201).send(rows[0])
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  fastify.get('/generate/keys', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, provider, key_prefix, created_at, last_used_at
         FROM llm_keys WHERE user_id = $1 AND scope = 'user' AND revoked_at IS NULL ORDER BY created_at DESC`,
        [req.user.id]
      )
      return rows
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  fastify.delete('/generate/keys/:id', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    try {
      const { rowCount } = await pool.query(
        `UPDATE llm_keys SET revoked_at = NOW()
         WHERE id = $1 AND user_id = $2 AND scope = 'user' AND revoked_at IS NULL`,
        [req.params.id, req.user.id]
      )
      if (rowCount === 0) return reply.status(404).send({ error: 'Key not found', statusCode: 404 })
      return { success: true }
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  // ── Platform-wide LLM key management (admin-only) ───────────────────────
  // Stored the same way as BYO keys (llm_keys, AES-256-GCM encrypted_key),
  // scope='platform' instead of scoped by user_id. Falls back to the
  // OPENROUTER_API_KEY env var when no row is active (see POST /generate),
  // so an existing deployment keeps working with zero required action.

  fastify.post('/generate/platform-key', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (req.user.role !== 'admin') return reply.status(403).send({ error: 'Forbidden', statusCode: 403 })
    const { api_key } = req.body ?? {}
    if (!api_key || typeof api_key !== 'string' || api_key.trim().length < 10) {
      return reply.status(400).send({ error: 'api_key required', statusCode: 400 })
    }
    const client = await pool.connect()
    try {
      const trimmed = api_key.trim()
      await client.query('BEGIN')
      await client.query(`UPDATE llm_keys SET revoked_at = NOW() WHERE scope = 'platform' AND revoked_at IS NULL`)
      const { rows } = await client.query(
        `INSERT INTO llm_keys (user_id, provider, encrypted_key, key_prefix, scope)
         VALUES ($1, 'openrouter', $2, $3, 'platform') RETURNING id, key_prefix, created_at`,
        [req.user.id, encryptKey(trimmed), keyPrefix(trimmed)]
      )
      await client.query('COMMIT')
      return reply.status(201).send(rows[0])
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    } finally {
      client.release()
    }
  })

  fastify.get('/generate/platform-key', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (req.user.role !== 'admin') return reply.status(403).send({ error: 'Forbidden', statusCode: 403 })
    try {
      const { rows } = await pool.query(
        `SELECT id, key_prefix, created_at, last_used_at
         FROM llm_keys WHERE scope = 'platform' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`
      )
      return rows[0] ?? null
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  fastify.delete('/generate/platform-key', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (req.user.role !== 'admin') return reply.status(403).send({ error: 'Forbidden', statusCode: 403 })
    try {
      const { rowCount } = await pool.query(
        `UPDATE llm_keys SET revoked_at = NOW() WHERE scope = 'platform' AND revoked_at IS NULL`
      )
      if (rowCount === 0) return reply.status(404).send({ error: 'Chưa cấu hình platform key', statusCode: 404 })
      return { success: true }
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  // ── Generate exam from uploaded document ────────────────────────────────

  fastify.post('/generate', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    const authHeader = req.headers.authorization
    const data = await req.file()
    if (!data) return reply.status(400).send({ error: 'No file uploaded', statusCode: 400 })

    const fileType = MIME_TYPES[data.mimetype]
    if (!fileType) {
      return reply.status(400).send({
        error: 'Chỉ chấp nhận PDF, DOCX hoặc file text',
        statusCode: 400
      })
    }

    // Drain the file stream into a buffer BEFORE touching data.fields — with
    // @fastify/multipart, the "params" field is sent after "file" in our
    // multipart body, and reading data.fields first was observed to leave
    // toBuffer() with an empty result (surfaced as "Corrupted zip" on the
    // DOCX path). Buffering the file first, then reading fields, is safe.
    const buffer = await data.toBuffer()

    let params
    try {
      params = JSON.parse(data.fields?.params?.value ?? '{}')
    } catch {
      return reply.status(400).send({ error: 'params phải là JSON hợp lệ', statusCode: 400 })
    }

    const keySource = params.key_source === 'platform' ? 'platform' : 'own'
    const language = params.language === 'en' ? 'en' : 'vi'
    const difficulty = params.difficulty ?? 'trung bình'

    const settings = await getAdminSettings([
      'ai_generation_enabled', 'ai_generation_credit_cost', 'ai_generation_default_model',
      'ai_generation_max_file_size_mb', 'ai_generation_max_questions', 'ai_generation_pdf_engine',
      'default_exam_cost'
    ])
    const defaultModel = settings.ai_generation_default_model || DEFAULT_MODEL
    let pdfEngine = PDF_ENGINES.includes(settings.ai_generation_pdf_engine)
      ? settings.ai_generation_pdf_engine
      : DEFAULT_PDF_ENGINE
    // `firecrawl` needs both its own API key and S3 credentials (it hosts the
    // PDF behind a signed URL). Fall back rather than fail: credits are
    // deducted further down, before any of this runs, so an admin
    // misconfiguration would otherwise charge the teacher for a generation
    // that could never succeed.
    if (pdfEngine === 'firecrawl' && !(isFirecrawlConfigured() && isDocHostConfigured())) {
      fastify.log.warn('pdf_engine=firecrawl selected but FIRECRAWL_API_KEY/AWS credentials are missing — falling back')
      pdfEngine = DEFAULT_PDF_ENGINE
    }
    const maxFileSizeMb = Number(settings.ai_generation_max_file_size_mb ?? 20)
    const maxQuestions = Number(settings.ai_generation_max_questions ?? 50)
    const questionCount = Math.max(1, Math.min(Number(params.question_count) || 15, maxQuestions))

    if (buffer.length > maxFileSizeMb * 1024 * 1024) {
      return reply.status(400).send({ error: `File quá lớn. Tối đa ${maxFileSizeMb}MB`, statusCode: 400 })
    }

    let apiKey
    let model
    let creditsCharged = null

    if (keySource === 'platform') {
      if (settings.ai_generation_enabled !== 'true') {
        return reply.status(403).send({ error: 'Tính năng dùng key nền tảng chưa được bật', statusCode: 403 })
      }
      // Platform-key generations always use the admin-configured default —
      // no per-request model choice, since admin controls platform spend.
      model = defaultModel
      const { rows: platformKeyRows } = await pool.query(
        `SELECT id, encrypted_key FROM llm_keys
         WHERE scope = 'platform' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`
      )
      if (platformKeyRows.length > 0) {
        try {
          apiKey = decryptKey(platformKeyRows[0].encrypted_key)
        } catch (err) {
          fastify.log.error(err)
          return reply.status(500).send({ error: 'Không thể giải mã platform key', statusCode: 500 })
        }
        pool.query(`UPDATE llm_keys SET last_used_at = NOW() WHERE id = $1`, [platformKeyRows[0].id]).catch(() => {})
      } else {
        apiKey = process.env.OPENROUTER_API_KEY
      }
      if (!apiKey) {
        return reply.status(500).send({ error: 'Chưa cấu hình key nền tảng', statusCode: 500 })
      }
      const cost = Math.max(0, Number(settings.ai_generation_credit_cost ?? 5))
      const deductRes = await fetch(`${USER_SERVICE_URL}/internal/credits/deduct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-key': process.env.INTERNAL_API_KEY },
        body: JSON.stringify({ user_id: req.user.id, amount: cost })
      })
      if (!deductRes.ok) {
        const err = await deductRes.json().catch(() => ({}))
        return reply.status(deductRes.status).send({ error: err.error ?? 'Không đủ credit', statusCode: deductRes.status })
      }
      creditsCharged = cost
    } else {
      // Own key — free model choice, it's the teacher's own key/cost.
      model = isPlausibleModelSlug(params.model) ? params.model.trim() : defaultModel
      const { rows } = await pool.query(
        `SELECT id, encrypted_key FROM llm_keys
         WHERE user_id = $1 AND scope = 'user' AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`,
        [req.user.id]
      )
      if (rows.length === 0) {
        return reply.status(400).send({ error: 'Chưa lưu LLM API key. Vui lòng nhập key trước.', statusCode: 400 })
      }
      try {
        apiKey = decryptKey(rows[0].encrypted_key)
      } catch (err) {
        fastify.log.error(err)
        return reply.status(500).send({ error: 'Không thể giải mã key đã lưu', statusCode: 500 })
      }
      pool.query(`UPDATE llm_keys SET last_used_at = NOW() WHERE id = $1`, [rows[0].id]).catch(() => {})
    }

    let job
    try {
      job = await createProcessingJob({
        userId: req.user.id, keySource, model, filename: data.filename, fileType, creditsCharged
      })
    } catch (err) {
      await refundCredits(req.user.id, creditsCharged, fastify.log)
      throw err
    }

    reply.status(202).send({ job_id: job.id })

    // Fire-and-forget: the HTTP response is already sent above, so the LLM
    // call + exam import run in the background — same pattern as the
    // collection badge-award check (see CLAUDE.md). The frontend polls
    // GET /generate/jobs/:id for completion instead of holding the request
    // open, which is what let a slow model's response arrive after
    // Cloudflare's edge had already returned a 524 to the client.
    const defaultExamCost = Math.max(0, Number(settings.default_exam_cost ?? 10))
    ;(async () => {
      let importedExamId = null
      try {
        // DOCX always needs local extraction (no native content block); a PDF
        // needs it only under a pre-extraction engine like `firecrawl`.
        let extractedText
        if (fileType === 'docx') {
          extractedText = await extractDocxText(buffer)
        } else if (fileType === 'pdf' && PRE_EXTRACTED_PDF_ENGINES.includes(pdfEngine)) {
          extractedText = await extractPdfViaFirecrawl(buffer)
        }

        const documentBlock = buildDocumentBlock({
          mimetype: data.mimetype,
          buffer,
          filename: data.filename,
          extractedText
        })
        const { exam } = await generateExam({ apiKey, model, documentBlock, questionCount, language, difficulty, pdfEngine })
        const examId = await importExam(authHeader, exam, defaultExamCost, language)
        importedExamId = examId
        await finalizeJob(job.id, { status: 'completed', questionCount: exam.questions.length, examId })
        notify('generation.completed', {
          recipients: [{ role: 'owner', user_id: req.user.id }],
          payload: {
            teacherName: req.user.email,
            examTitle: exam.title,
            examId,
            questionCount: exam.questions.length,
            model,
            keySource,
            jobId: job.id,
            sourceFilename: data.filename,
            completedAt: new Date().toISOString()
          }
        })
      } catch (err) {
        fastify.log.error(err)
        // Always stamp the input characteristics onto the stored detail — the
        // most common failure ("model saw an empty document") can only be
        // diagnosed from the file type/size and the PDF engine in use.
        const errorDetail = {
          ...(err.detail ?? { source: 'generator-service', message: err.message }),
          file_type: fileType,
          file_size_bytes: buffer.length,
          ...(fileType === 'pdf' ? { pdf_engine: pdfEngine } : {})
        }
        // No refund once the exam exists (e.g. only the job update failed).
        if (!importedExamId && creditsCharged) {
          errorDetail.credits_refunded = await refundCredits(req.user.id, creditsCharged, fastify.log)
        }
        await finalizeJob(job.id, { status: 'failed', errorMessage: err.message, errorDetail }).catch(() => {})
        notify('generation.failed', {
          recipients: [{ role: 'owner', user_id: req.user.id }],
          payload: {
            teacherName: req.user.email,
            errorMessage: err.message,
            model,
            keySource,
            jobId: job.id,
            sourceFilename: data.filename,
            failedAt: new Date().toISOString()
          }
        })
      }
    })()
  })

  // ── Job history ──────────────────────────────────────────────────────────

  fastify.get('/generate/jobs', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM generation_jobs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [req.user.id]
      )
      return rows
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  fastify.get('/generate/jobs/:id', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM generation_jobs WHERE id = $1 AND user_id = $2`,
        [req.params.id, req.user.id]
      )
      if (rows.length === 0) return reply.status(404).send({ error: 'Job not found', statusCode: 404 })
      return rows[0]
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })
}
