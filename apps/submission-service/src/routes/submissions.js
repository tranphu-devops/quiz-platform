import crypto from 'node:crypto'
import { subject } from '@casl/ability'
import { pool } from '../db.js'
import { verifyAuth } from '../middleware/auth.js'
import { notify } from '../lib/notify.js'

// Session is considered "stale" if no heartbeat in this many seconds.
// Allows legitimate re-login/crash recovery without manual intervention.
const SESSION_STALE_SECS = 300

// exam_id is interpolated into internal service URLs below — validate the
// shape first so a crafted value can't be used to probe internal hosts (SSRF).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v)

// ── Shared grading logic ──────────────────────────────────────────────────────

export function isCorrect(q, studentAnswer) {
  // A question with no answer key can't be answered correctly — without this,
  // an unanswered single question (null) would equal a null key.
  if (!q.correct_answer) return false
  if (q.question_type === 'multiple') {
    const sorted = Array.isArray(studentAnswer) ? [...studentAnswer].sort().join(',') : ''
    return sorted === q.correct_answer
  }
  return studentAnswer === q.correct_answer
}

export function buildGradeResult(exam, answers) {
  const questions = exam.questions
  let score = 0, total_points = 0

  for (const q of questions) {
    total_points += q.points ?? 1
    if (isCorrect(q, answers[q.id])) score += q.points ?? 1
  }

  const percentage = total_points > 0 ? (score / total_points) * 100 : 0

  const results_detail = {
    show_explanation: exam.show_explanation ?? false,
    passing_score: exam.passing_score ?? null,
    allow_retake: exam.allow_retake ?? false,
    questions: questions.map(q => {
      const sa = answers[q.id] ?? null
      const correct = isCorrect(q, sa)
      return {
        id: q.id, content: q.content, options: q.options,
        question_type: q.question_type ?? 'single',
        correct_answer: q.correct_answer, student_answer: sa,
        is_correct: correct, points: q.points ?? 1,
        earned: correct ? (q.points ?? 1) : 0,
        explanation: q.explanation ?? null
      }
    })
  }

  return { score, total_points, percentage, results_detail }
}

// How long after expires_at a submit may still carry new answers. Covers the
// take page's auto-submit at 00:00 plus network latency; past it, only what
// was already saved via /progress is graded.
const SUBMIT_GRACE_MS = 30_000

// Hard cap on GET /submissions — the endpoint has no paging and the dashboards
// only show recent rows.
const LIST_LIMIT = 1000

// The answer key (and per-question correctness, which leaks it by elimination)
// is only for someone who passed an exam whose author enabled the review —
// the same rule the result page applies. Enforced here so it can't be read
// straight off the API. Teachers/admins always get the full detail.
export function redactResults(results_detail, percentage, { privileged = false } = {}) {
  if (!results_detail || privileged) return results_detail
  const passed = results_detail.passing_score == null || percentage >= results_detail.passing_score
  if (passed && results_detail.show_explanation) return results_detail
  return { ...results_detail, questions: [] }
}

async function awardBadgesIfEarned(userId, examId, log, studentName = null) {
  if (!isUuid(examId)) return
  try {
    const collectionsRes = await fetch(
      `${process.env.EXAM_SERVICE_URL}/collections/internal/check-badge?exam_id=${examId}`,
      { headers: { 'x-internal-key': process.env.INTERNAL_API_KEY } }
    )
    if (!collectionsRes.ok) return
    const collections = await collectionsRes.json()
    if (!collections.length) return

    for (const col of collections) {
      const examIds = col.exam_ids ?? []
      if (!examIds.length) continue

      const placeholders = examIds.map((_, i) => `$${i + 2}`).join(', ')
      const r = await pool.query(
        `SELECT COUNT(DISTINCT s.exam_id) AS passed_count
         FROM quiz_submissions.submissions s
         JOIN quiz_exams.exams e ON e.id = s.exam_id
         WHERE s.user_id = $1
           AND s.exam_id IN (${placeholders})
           AND s.status IN ('completed', 'timed_out')
           AND (e.passing_score IS NULL OR s.percentage >= e.passing_score)`,
        [userId, ...examIds]
      )
      const passedCount = parseInt(r.rows[0]?.passed_count ?? 0, 10)
      if (passedCount >= examIds.length) {
        const insertRes = await pool.query(
          `INSERT INTO quiz_submissions.student_badges (user_id, collection_id)
           VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING user_id`,
          [userId, col.id]
        )
        if (insertRes.rowCount > 0) {
          notify('badge.earned', {
            recipients: [{ role: 'owner', user_id: userId }],
            payload: {
              collectionTitle: col.title,
              collectionId: col.id,
              badgeImageUrl: col.badge_image_url ?? null,
              examCount: examIds.length,
              studentName,
              earnedAt: new Date().toISOString()
            }
          })
        }
      }
    }
  } catch (err) {
    log.warn({ err }, 'badge award failed (non-critical)')
  }
}

// Inline-grade an expired in_progress submission so it doesn't block a new attempt.
// Uses UPDATE ... WHERE status='in_progress' as optimistic lock against the batch grader.
async function gradeExpiredInline(submission, exam, log) {
  try {
    const answers = submission.answers ?? {}
    const { score, total_points, percentage, results_detail } = buildGradeResult(exam, answers)
    await pool.query(
      `UPDATE submissions
          SET status = 'timed_out', score = $1, total_points = $2,
              percentage = $3, results_detail = $4, submitted_at = NOW()
        WHERE id = $5 AND status = 'in_progress'`,
      [score, total_points, percentage, JSON.stringify(results_detail), submission.id]
    )
    const passed = exam.passing_score == null || percentage >= exam.passing_score
    if (passed) awardBadgesIfEarned(submission.user_id, submission.exam_id, log).catch(() => {})
  } catch (err) {
    log.warn({ err }, 'inline grade of expired submission failed (non-critical)')
  }
}

// ── Route plugin ──────────────────────────────────────────────────────────────

export default async function submissionRoutes(fastify) {
  fastify.addHook('preHandler', async (req, reply) => {
    if (req.url === '/health') return
    // Anonymous trial: no account, no credits, nothing persisted — see the
    // route below. Everything else in this file still requires a token.
    if (req.url === '/submissions/guest-submit') return
    await verifyAuth(req, reply)
  })

  // POST /submissions/guest-submit
  // Grades a one-shot anonymous attempt and returns the result directly —
  // no row is written to `submissions`, no credits move, no badges/notify.
  // This is deliberately not "the same as a real submission minus the DB
  // write": it skips start's session/resume/max_attempts/cooldown machinery
  // entirely, because none of that has meaning without an account to key it
  // on. A guest can retake the same exam as many times as they like; the
  // rate limit below is the only throttle.
  fastify.post('/submissions/guest-submit', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { exam_id, answers } = req.body ?? {}
    if (!exam_id) {
      return reply.status(400).send({ error: 'exam_id required', statusCode: 400 })
    }
    if (!isUuid(exam_id)) {
      return reply.status(400).send({ error: 'exam_id không hợp lệ', statusCode: 400 })
    }

    try {
      const examRes = await fetch(
        `${process.env.EXAM_SERVICE_URL}/exams/internal/${exam_id}`,
        { headers: { 'x-internal-key': process.env.INTERNAL_API_KEY } }
      )
      if (!examRes.ok) {
        return reply.status(404).send({ error: 'Exam not found', statusCode: 404 })
      }
      const exam = await examRes.json()

      // The internal endpoint doesn't filter by is_published/scheduled_at
      // (its only other caller is the grader, acting on submissions that
      // already exist) — this route is the first fully anonymous entry
      // point, so it re-checks both explicitly.
      if (!exam.is_published) {
        return reply.status(404).send({ error: 'Exam not found', statusCode: 404 })
      }
      if (exam.scheduled_at && new Date(exam.scheduled_at) > new Date()) {
        return reply.status(423).send({
          error: 'Đề thi chưa mở. Vui lòng chờ đến thời gian quy định.',
          scheduled_at: exam.scheduled_at,
          statusCode: 423
        })
      }

      const { score, total_points, percentage, results_detail } = buildGradeResult(exam, answers ?? {})
      return reply.send({
        guest: true,
        exam_id,
        score,
        total_points,
        percentage,
        results_detail: redactResults(results_detail, percentage),
        submitted_at: new Date().toISOString()
      })
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  // POST /submissions/start
  // Creates an in_progress submission row and deducts credits.
  // If an unexpired in_progress row already exists, resumes it without charging again.
  // If an expired in_progress row exists, grades it inline then allows a fresh start.
  fastify.post('/submissions/start', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (req.ability.cannot('create', 'Submission')) {
      return reply.status(403).send({ error: 'Forbidden', statusCode: 403 })
    }

    const { exam_id } = req.body ?? {}
    if (!exam_id) {
      return reply.status(400).send({ error: 'exam_id required', statusCode: 400 })
    }
    if (!isUuid(exam_id)) {
      return reply.status(400).send({ error: 'exam_id không hợp lệ', statusCode: 400 })
    }

    try {
      // ── Fetch exam (needed for all subsequent checks) ──────────────────────
      const examRes = await fetch(
        `${process.env.EXAM_SERVICE_URL}/exams/internal/${exam_id}`,
        { headers: { 'x-internal-key': process.env.INTERNAL_API_KEY } }
      )
      if (!examRes.ok) {
        return reply.status(404).send({ error: 'Exam not found', statusCode: 404 })
      }
      const exam = await examRes.json()

      // The internal endpoint returns drafts too (the grader needs them for
      // rows that already exist) — a draft must not be startable.
      if (!exam.is_published && req.user.role !== 'admin') {
        return reply.status(404).send({ error: 'Exam not found', statusCode: 404 })
      }

      // ── Scheduled exam lock ────────────────────────────────────────────────
      if (exam.scheduled_at && new Date(exam.scheduled_at) > new Date()) {
        return reply.status(423).send({
          error: 'Đề thi chưa mở. Vui lòng chờ đến thời gian quy định.',
          scheduled_at: exam.scheduled_at,
          statusCode: 423
        })
      }

      // ── Resume or clean up any existing in_progress submission ─────────────
      const ipRes = await pool.query(
        `SELECT id, user_id, exam_id, expires_at, answers, exam_session_id, session_last_active FROM submissions
          WHERE exam_id = $1 AND user_id = $2 AND status = 'in_progress'
          LIMIT 1`,
        [exam_id, req.user.id]
      )
      if (ipRes.rows.length > 0) {
        const existing = ipRes.rows[0]
        if (new Date(existing.expires_at) > new Date()) {
          // Block if another session is actively using this submission
          if (existing.exam_session_id && existing.session_last_active) {
            const staleSecs = (Date.now() - new Date(existing.session_last_active).getTime()) / 1000
            if (staleSecs < SESSION_STALE_SECS) {
              return reply.status(423).send({
                error: 'Bài thi này đang được làm trên một thiết bị khác. Nếu thiết bị đó gặp sự cố, vui lòng thử lại sau vài phút.',
                reason: 'session_conflict',
                statusCode: 423
              })
            }
          }
          // Session stale or not set — claim it for this device
          const sessionId = crypto.randomUUID()
          await pool.query(
            `UPDATE submissions SET exam_session_id = $1, session_last_active = NOW() WHERE id = $2`,
            [sessionId, existing.id]
          )
          return reply.send({
            success: true,
            submission_id: existing.id,
            expires_at: existing.expires_at,
            session_id: sessionId,
            answers: existing.answers ?? {},
            credit_cost: 0,
            new_balance: null,
            resumed: true
          })
        }
        // Expired — grade it inline so it counts toward max_attempts, then continue
        await gradeExpiredInline(existing, exam, fastify.log)
      }

      // ── max_attempts (only completed/timed_out rows count) ─────────────────
      if (exam.max_attempts != null) {
        const countRes = await pool.query(
          `SELECT COUNT(*)::int AS n FROM submissions
            WHERE exam_id = $1 AND user_id = $2 AND status IN ('completed', 'timed_out')`,
          [exam_id, req.user.id]
        )
        if (countRes.rows[0].n >= exam.max_attempts) {
          return reply.status(429).send({
            error: `Đã đạt giới hạn ${exam.max_attempts} lần thi cho đề thi này`,
            reason: 'max_attempts',
            statusCode: 429
          })
        }
      }

      // ── Cooldown (only completed/timed_out rows count) ─────────────────────
      if (exam.cooldown_minutes > 0) {
        const lastRes = await pool.query(
          `SELECT submitted_at FROM submissions
            WHERE exam_id = $1 AND user_id = $2 AND status IN ('completed', 'timed_out')
            ORDER BY submitted_at DESC LIMIT 1`,
          [exam_id, req.user.id]
        )
        if (lastRes.rows.length > 0) {
          const elapsed = (Date.now() - new Date(lastRes.rows[0].submitted_at).getTime()) / 60000
          if (elapsed < exam.cooldown_minutes) {
            const remaining = Math.ceil(exam.cooldown_minutes - elapsed)
            return reply.status(429).send({
              error: `Cần chờ ${remaining} phút nữa trước khi thi lại`,
              reason: 'cooldown',
              cooldown_remaining: remaining,
              statusCode: 429
            })
          }
        }
      }

      // ── Create the in_progress row, then charge ────────────────────────────
      // Row first: the partial unique index (one in_progress row per
      // exam+user, migration 0025) makes a concurrent second start fail here,
      // before any credit moves — so a double-click can't be charged twice,
      // and max_attempts/cooldown can't be raced past. If charging then fails,
      // the row is removed again.
      const creditCost = exam.credit_cost ?? 10
      const timeLimit = exam.time_limit ?? 30
      const sessionId = crypto.randomUUID()
      let insertRes
      try {
        insertRes = await pool.query(
          `INSERT INTO submissions (exam_id, user_id, status, started_at, expires_at, exam_session_id, session_last_active)
           VALUES ($1, $2, 'in_progress', NOW(), NOW() + ($3 * interval '1 minute'), $4, NOW())
           RETURNING id, expires_at`,
          [exam_id, req.user.id, timeLimit, sessionId]
        )
      } catch (err) {
        if (err.code === '23505') {
          return reply.status(409).send({ error: 'Bài thi này đang được bắt đầu ở một phiên khác', reason: 'already_started', statusCode: 409 })
        }
        throw err
      }
      const { id: submission_id, expires_at } = insertRes.rows[0]
      const discard = () => pool.query(`DELETE FROM submissions WHERE id = $1 AND status = 'in_progress'`, [submission_id])
        .catch((err) => fastify.log.error({ err, submission_id }, 'failed to discard uncharged submission'))

      let deductRes
      try {
        deductRes = await fetch(
          `${process.env.USER_SERVICE_URL}/internal/credits/deduct`,
          {
            method: 'POST',
            headers: { 'x-internal-key': process.env.INTERNAL_API_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_id: req.user.id, amount: creditCost })
          }
        )
      } catch (err) {
        await discard()
        throw err
      }

      if (deductRes.status === 402) {
        await discard()
        const err = await deductRes.json()
        return reply.status(402).send({ error: err.error, credit_cost: creditCost, statusCode: 402 })
      }
      if (!deductRes.ok) {
        await discard()
        const rawBody = await deductRes.text().catch(() => '')
        fastify.log.error({ status: deductRes.status, body: rawBody }, 'user-service credit deduct failed')
        return reply.status(500).send({ error: 'Credit service error', detail: deductRes.status, statusCode: 500 })
      }
      const { new_balance } = await deductRes.json()

      return reply.send({ success: true, submission_id, expires_at, session_id: sessionId, credit_cost: creditCost, new_balance })
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  // PUT /submissions/:id/progress
  // Saves the student's current answers without grading. Fire-and-forget safe.
  fastify.put('/submissions/:id/progress', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { id } = req.params
    const { answers } = req.body ?? {}
    if (!isUuid(id)) {
      return reply.status(404).send({ error: 'Submission not found', statusCode: 404 })
    }

    try {
      const result = await pool.query('SELECT * FROM submissions WHERE id = $1', [id])
      if (!result.rows.length) {
        return reply.status(404).send({ error: 'Submission not found', statusCode: 404 })
      }

      const sub = result.rows[0]
      if (sub.user_id !== req.user.id) {
        return reply.status(403).send({ error: 'Forbidden', statusCode: 403 })
      }
      if (sub.status !== 'in_progress') {
        return reply.status(409).send({ error: 'Bài thi đã được nộp', statusCode: 409 })
      }
      if (sub.expires_at && new Date(sub.expires_at) < new Date()) {
        return reply.status(410).send({ error: 'Bài thi đã hết giờ', statusCode: 410 })
      }
      // Reject saves from a session that was superseded by another device
      const incomingSession = req.headers['x-exam-session']
      if (sub.exam_session_id && sub.exam_session_id !== incomingSession) {
        return reply.status(409).send({ error: 'Phiên làm bài không còn hiệu lực', reason: 'session_conflict', statusCode: 409 })
      }

      await pool.query(
        'UPDATE submissions SET answers = $1, session_last_active = NOW() WHERE id = $2',
        [JSON.stringify(answers ?? {}), id]
      )
      return reply.send({ saved: true })
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  // POST /submissions/:id/submit
  // Grades an in_progress submission and marks it completed.
  // Returns 409 if already graded (e.g. by the batch auto-grader).
  fastify.post('/submissions/:id/submit', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (req.ability.cannot('create', 'Submission')) {
      return reply.status(403).send({ error: 'Forbidden', statusCode: 403 })
    }

    const { id } = req.params
    const { answers } = req.body ?? {}
    if (!isUuid(id)) {
      return reply.status(404).send({ error: 'Submission not found', statusCode: 404 })
    }

    try {
      const result = await pool.query('SELECT * FROM submissions WHERE id = $1', [id])
      if (!result.rows.length) {
        return reply.status(404).send({ error: 'Submission not found', statusCode: 404 })
      }

      const sub = result.rows[0]
      if (sub.user_id !== req.user.id) {
        return reply.status(403).send({ error: 'Forbidden', statusCode: 403 })
      }
      if (sub.status !== 'in_progress') {
        return reply.status(409).send({ error: 'Bài thi đã được nộp', submission_id: sub.id, statusCode: 409 })
      }
      const incomingSession = req.headers['x-exam-session']
      if (sub.exam_session_id && sub.exam_session_id !== incomingSession) {
        return reply.status(409).send({ error: 'Phiên làm bài không còn hiệu lực', reason: 'session_conflict', submission_id: sub.id, statusCode: 409 })
      }

      if (!isUuid(sub.exam_id)) {
        return reply.status(500).send({ error: 'Invalid exam reference', statusCode: 500 })
      }
      const examRes = await fetch(
        `${process.env.EXAM_SERVICE_URL}/exams/internal/${sub.exam_id}?include_deleted=1`,
        { headers: { 'x-internal-key': process.env.INTERNAL_API_KEY } }
      )
      if (!examRes.ok) {
        return reply.status(500).send({ error: 'Exam fetch failed', statusCode: 500 })
      }
      const exam = await examRes.json()

      // Past the deadline (plus grace) the request body is ignored: only the
      // answers already saved via /progress count, exactly as if the batch
      // grader had got there first.
      const late = sub.expires_at && Date.now() > new Date(sub.expires_at).getTime() + SUBMIT_GRACE_MS
      const finalAnswers = late ? (sub.answers ?? {}) : (answers ?? sub.answers ?? {})
      const { score, total_points, percentage, results_detail } = buildGradeResult(exam, finalAnswers)

      const updateRes = await pool.query(
        `UPDATE submissions
            SET status = $7, answers = $1, score = $2, total_points = $3,
                percentage = $4, results_detail = $5, submitted_at = NOW()
          WHERE id = $6 AND status = 'in_progress'
          RETURNING id, exam_id, user_id, score, total_points, percentage, status, submitted_at`,
        [JSON.stringify(finalAnswers), score, total_points, percentage, JSON.stringify(results_detail), id, late ? 'timed_out' : 'completed']
      )

      if (!updateRes.rows.length) {
        // Race: batch grader already updated it — treat as already submitted
        return reply.status(409).send({ error: 'Bài thi đã được nộp', submission_id: id, statusCode: 409 })
      }

      const passed = exam.passing_score == null || percentage >= exam.passing_score
      if (passed) awardBadgesIfEarned(req.user.id, sub.exam_id, fastify.log, req.user.email).catch(() => {})

      notify('submission.completed', {
        recipients: [
          { role: 'owner', user_id: req.user.id },
          ...(exam.created_by ? [{ role: 'teacher', user_id: exam.created_by }] : [])
        ],
        payload: {
          studentName: req.user.email,
          examTitle: exam.title,
          examId: exam.id,
          submissionId: id,
          percentage,
          passed,
          score,
          totalPoints: total_points,
          passingScore: exam.passing_score ?? null,
          questionCount: exam.questions?.length ?? null,
          submittedAt: updateRes.rows[0].submitted_at
        }
      })

      return reply.status(200).send(updateRes.rows[0])
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  // NOTE: The legacy `POST /submissions` endpoint (grade-and-insert in one shot)
  // was removed — it bypassed credit deduction, max_attempts, cooldown and
  // scheduling gates. All grading now goes through the start → submit flow:
  // `POST /submissions/start` (deducts credit, creates in_progress) then
  // `POST /submissions/:id/submit` (grades that row).

  // GET /submissions/active?exam_id=
  // Returns the caller's current in_progress submission for an exam (if not expired).
  // Used by take page to detect a resumable session after re-login or cross-device navigation.
  fastify.get('/submissions/active', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { exam_id } = req.query
    if (!isUuid(exam_id)) {
      return reply.status(400).send({ error: 'exam_id không hợp lệ', statusCode: 400 })
    }

    try {
      const result = await pool.query(
        `SELECT id, exam_id, user_id, answers, started_at, expires_at, exam_session_id, session_last_active
           FROM submissions
          WHERE exam_id = $1 AND user_id = $2
            AND status = 'in_progress' AND expires_at > NOW()
          LIMIT 1`,
        [exam_id, req.user.id]
      )

      if (!result.rows.length) {
        return reply.status(404).send({ error: 'No active submission', statusCode: 404 })
      }

      const sub = result.rows[0]

      // Block if another session is actively using this submission
      if (sub.exam_session_id && sub.session_last_active) {
        const staleSecs = (Date.now() - new Date(sub.session_last_active).getTime()) / 1000
        if (staleSecs < SESSION_STALE_SECS) {
          return reply.status(423).send({
            error: 'Bài thi này đang được làm trên một thiết bị khác. Nếu thiết bị đó gặp sự cố, vui lòng thử lại sau vài phút.',
            reason: 'session_conflict',
            statusCode: 423
          })
        }
      }

      // Claim session for this device
      const sessionId = crypto.randomUUID()
      await pool.query(
        `UPDATE submissions SET exam_session_id = $1, session_last_active = NOW() WHERE id = $2`,
        [sessionId, sub.id]
      )
      const { exam_session_id: _drop1, session_last_active: _drop2, ...subData } = sub
      return { ...subData, session_id: sessionId }
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  // GET /submissions/:id
  fastify.get('/submissions/:id', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { id } = req.params
    if (!isUuid(id)) {
      return reply.status(404).send({ error: 'Submission not found', statusCode: 404 })
    }

    try {
      const result = await pool.query('SELECT * FROM submissions WHERE id = $1', [id])
      if (!result.rows.length) {
        return reply.status(404).send({ error: 'Submission not found', statusCode: 404 })
      }

      const sub = result.rows[0]
      if (req.ability.cannot('read', subject('Submission', sub))) {
        return reply.status(403).send({ error: 'Forbidden', statusCode: 403 })
      }
      const isOwner = sub.user_id === req.user.id
      // A teacher reads submissions to their own exams, not everyone's.
      if (req.user.role === 'teacher' && !isOwner) {
        const own = await pool.query(
          'SELECT 1 FROM quiz_exams.exams WHERE id = $1 AND created_by = $2', [sub.exam_id, req.user.id]
        )
        if (!own.rows.length) return reply.status(403).send({ error: 'Forbidden', statusCode: 403 })
      }

      const privileged = !isOwner && (req.user.role === 'teacher' || req.user.role === 'admin')
      return { ...sub, results_detail: redactResults(sub.results_detail, sub.percentage, { privileged }) }
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })

  // GET /submissions?examId=&userId=&status=in_progress
  fastify.get('/submissions', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const { examId, userId, status } = req.query

    try {
      const conditions = []
      const params = []

      if (status === 'in_progress') {
        // Only current user's own unexpired in-progress submissions
        conditions.push(`status = 'in_progress'`, `expires_at > NOW()`)
        params.push(req.user.id)
        conditions.push(`user_id = $${params.length}`)
      } else {
        conditions.push(`status != 'in_progress'`)
        if ((examId && !isUuid(examId)) || (userId && !isUuid(userId))) {
          return reply.status(400).send({ error: 'examId/userId không hợp lệ', statusCode: 400 })
        }
        if (req.user.role === 'teacher') {
          // Own attempts + attempts on exams this teacher authored.
          params.push(req.user.id)
          conditions.push(`(user_id = $${params.length} OR exam_id IN (SELECT id FROM quiz_exams.exams WHERE created_by = $${params.length}))`)
        }
        if (examId) {
          params.push(examId)
          conditions.push(`exam_id = $${params.length}`)
        }
        if (userId) {
          if (userId !== req.user.id && !['admin', 'teacher'].includes(req.user.role)) {
            return reply.status(403).send({ error: 'Forbidden', statusCode: 403 })
          }
          params.push(userId)
          conditions.push(`user_id = $${params.length}`)
        } else if (req.user.role === 'student') {
          params.push(req.user.id)
          conditions.push(`user_id = $${params.length}`)
        }
      }

      const result = await pool.query(
        `SELECT id, exam_id, user_id, score, total_points, percentage, status, submitted_at, expires_at
         FROM submissions WHERE ${conditions.join(' AND ')} ORDER BY submitted_at DESC LIMIT ${LIST_LIMIT}`,
        params
      )
      return result.rows
    } catch (err) {
      fastify.log.error(err)
      return reply.status(500).send({ error: 'Internal server error', statusCode: 500 })
    }
  })
}
