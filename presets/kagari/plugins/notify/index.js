/**
 * `kagari-notify` — job output triggers and notification redirection.
 *
 * A policy is attached to a job with `job_notify`. The plugin owns the policy
 * (the host has no per-job notification API), watches the job's output through
 * the jobs event stream, and delivers fact notices to the owner or a monitor
 * target:
 * - output trigger: unread chars/lines threshold, or a keyword match;
 * - time trigger: no output for `every_ms` while the job is still running;
 * - wake budget: after `wakeBudget` notices without a read, inject instead of
 *   waking the target.
 *
 * The host's own completion notice from tool-jobs is independent and cannot be
 * disabled; expect that notice in addition to policy notices.
 */

export const name = 'kagari-notify'

export const inject = ['tools', 'jobs', 'agents']

const DEFAULTS = {
  minChars: 300,
  minLines: 20,
  everyMs: 10 * 60 * 1000,
  wakeBudget: 5,
}

function bound(text, max = 1200) {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

function buildNotice(policy, job, trigger) {
  const lines = [
    `kagari job ${job.id} (${job.kind}): ${job.status}`,
    `trigger: ${trigger}`,
    `unread: ${policy.unreadChars} chars / ${policy.unreadLines} lines`,
  ]
  if (policy.tail !== '') lines.push('', bound(policy.tail))
  lines.push('', `job_output("${job.id}") to read; job_kill("${job.id}") to stop`)
  const text = lines.join('\n')
  return {
    role: 'user',
    id: crypto.randomUUID(),
    content: [{ type: 'text', text }],
    source: {
      kind: 'plugin:kagari-notify',
      form: 'notice',
      summary: `kagari job ${job.id}: ${trigger}`,
    },
  }
}

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config }
  /** jobId -> policy. */
  const policies = new Map()

  const deliver = (policy, job, trigger) => {
    const target = ctx.agents.get(policy.target) ?? ctx.agents.get(policy.owner)
    if (target === undefined) return false
    const notice = buildNotice(policy, job, trigger)
    if (policy.wakes < settings.wakeBudget) {
      if (target.status === 'idle') target.followup(notice)
      else target.steer(notice)
    } else {
      target.inject(notice)
    }
    policy.lastNotifiedAt = Date.now()
    policy.unreadChars = 0
    policy.unreadLines = 0
    policy.wakes += 1
    return true
  }

  const onOutput = policy => {
    let read
    try {
      read = ctx.jobs.readAt(policy.jobId, policy.cursor, policy.owner)
    } catch {
      return
    }
    policy.cursor = read.next
    let text = ''
    for (const chunk of read.chunks) {
      if (chunk.channel === 'log') continue
      text += chunk.text
    }
    if (text === '') return
    policy.unreadChars += text.length
    policy.unreadLines += text.split('\n').length - 1
    policy.tail = (policy.tail + text).slice(-2000)
    policy.lastActivityAt = Date.now()
    let job
    try {
      job = ctx.jobs.get(policy.jobId, policy.owner)
    } catch {
      return
    }
    const keyword = policy.keywords.find(candidate => text.includes(candidate))
    if (keyword !== undefined) {
      deliver(policy, job, `keyword "${keyword}"`)
      return
    }
    if (policy.unreadChars >= policy.minChars || policy.unreadLines >= policy.minLines) {
      deliver(policy, job, 'output threshold')
    }
  }

  ctx.effect(() => ctx.jobs.events.subscribe({ owners: 'scope' }, event => {
    if (event.type === 'output') {
      const policy = policies.get(event.id)
      if (policy !== undefined) onOutput(policy)
      return
    }
    if (event.type === 'settled') {
      const policy = policies.get(event.job.id)
      if (policy !== undefined) {
        deliver(policy, event.job, 'settled')
        policy.abort?.abort()
        policies.delete(event.job.id)
      }
      return
    }
    if (event.type === 'removed') policies.delete(event.job.id)
  }), 'kagari-notify.events')

  const check = () => {
    const now = Date.now()
    for (const policy of [...policies.values()]) {
      let job
      try {
        job = ctx.jobs.get(policy.jobId, policy.owner)
      } catch {
        policies.delete(policy.jobId)
        continue
      }
      if (job.status !== 'running' && job.status !== 'stopping') {
        policies.delete(policy.jobId)
        continue
      }
      if (now - policy.lastActivityAt < policy.everyMs) continue
      if (now - policy.lastNotifiedAt < policy.everyMs) continue
      deliver(policy, job, 'time')
    }
  }
  const timer = setInterval(check, 60_000)
  timer.unref?.()
  ctx.effect(() => () => clearInterval(timer), 'kagari-notify.timer')
  ctx.effect(() => () => {
    for (const policy of policies.values()) policy.abort?.abort()
    policies.clear()
  }, 'kagari-notify.policies')

  ctx.tools.register({
    name: 'job_notify',
    description:
      'Attach a notification policy to a running job: notify the owner or a monitor session on output thresholds/keywords or after a quiet interval. The host completion notice remains independent.',
    parameters: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id to watch.' },
        notify_target: { type: 'string', description: 'Session id to notify; defaults to the job owner.' },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description: 'Immediate triggers when the new output contains one of these strings.',
        },
        min_chars: { type: 'integer', description: 'Unread character threshold (default 300).' },
        min_lines: { type: 'integer', description: 'Unread line threshold (default 20).' },
        every_ms: { type: 'integer', description: 'Quiet-time trigger interval (default 600000).' },
      },
      required: ['job_id'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['accepted', 'jobId', 'target'],
        properties: {
          accepted: { type: 'boolean' },
          jobId: { type: 'string' },
          target: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.accepted
          ? `notifications for ${value.jobId} -> ${value.target}`
          : `no job ${value.jobId}`,
      }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const caller = exec.agent?.id
      let job
      try {
        job = ctx.jobs.get(args.job_id, caller)
      } catch {
        return { accepted: false, jobId: args.job_id, target: '' }
      }
      const owner = job.owner ?? caller
      if (owner === undefined) return { accepted: false, jobId: args.job_id, target: '' }
      if (job.status !== 'running' && job.status !== 'stopping') {
        return { accepted: false, jobId: args.job_id, target: '' }
      }
      let cursor = 0
      try {
        cursor = ctx.jobs.readAt(job.id, 0, owner).next
      } catch {
        // A job whose output cannot be read yet starts at zero.
      }
      const existing = policies.get(job.id)
      const target = args.notify_target ?? existing?.target ?? owner
      const policy = {
        jobId: job.id,
        owner,
        target,
        cursor,
        keywords: Array.isArray(args.keywords) ? args.keywords.filter(word => typeof word === 'string') : existing?.keywords ?? [],
        minChars: typeof args.min_chars === 'number' ? args.min_chars : existing?.minChars ?? settings.minChars,
        minLines: typeof args.min_lines === 'number' ? args.min_lines : existing?.minLines ?? settings.minLines,
        everyMs: typeof args.every_ms === 'number' ? args.every_ms : existing?.everyMs ?? settings.everyMs,
        unreadChars: 0,
        unreadLines: 0,
        tail: existing?.tail ?? '',
        wakes: existing?.wakes ?? 0,
        lastActivityAt: Date.now(),
        lastNotifiedAt: 0,
        abort: new AbortController(),
      }
      // A live waiter makes the registry mark settlement `awaited`, which is
      // the public signal tool-jobs uses to skip its own completion notice.
      // kagari-notify then owns the final notice for this job.
      ctx.jobs.wait(job.id, 7 * 24 * 60 * 60 * 1000, owner, policy.abort.signal).catch(() => {})
      policies.set(job.id, policy)
      return { accepted: true, jobId: job.id, target }
    },
  })
}
