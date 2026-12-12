/**
 * Host half of the background-task progress bundle.
 *
 * It does two things:
 *
 *   1. adds one prompt section teaching agents to publish a parseable progress
 *      marker in a background task's own output;
 *   2. registers the `job_progress` tool plus the `jobProgress` session
 *      projection, so an agent can report a figure for a job whose own output
 *      carries no marker, and the browser half can read the latest report for
 *      every job without polling anything.
 *
 * The tool only records: it resolves which running job it refers to, normalises
 * the figure, and returns it with a `presentationMeta` payload. The projection
 * folds that payload out of the committed `tool/result` events, which keeps the
 * value reconstructable from the session log — the same rule every other
 * projected value follows — while `wire` carries it to the browser.
 */

/** Services this bundle needs; a composition without them leaves it inactive. */
export const inject = ['systemPrompt', 'tools', 'sessionProjections', 'jobs']

/** Session-projection key the browser half reads. */
const PROJECTION_KEY = 'jobProgress'

/** Tool name the model calls. */
const TOOL_NAME = 'job_progress'

/** The `presentationMeta` discriminator this projection recognises. */
const META_KIND = 'job-progress'

/**
 * The projection's two schemas.
 *
 * The registry types them structurally as `{ parse(value): unknown }` and only
 * calls `parse`, so a validating stand-in keeps this bundle free of a schema
 * library dependency; the values are produced by the fold below and clamped at
 * the tool boundary, which is the only writer.
 */
const identitySchema = { parse: value => value }

/** Clamp a model-supplied figure into the range a bar can draw. */
function clampPercent(value) {
  return Math.min(100, Math.max(0, value))
}

/**
 * Fold one committed event into the report state.
 *
 * Only a `tool/result` carrying this bundle's `presentationMeta` payload counts;
 * every other event returns the same state reference so the registry skips the
 * rest of the drive for it.
 * @param state - the current `{ reports }` state.
 * @param event - one committed session event.
 * @returns the next state, or the same reference when this event is irrelevant.
 */
function foldReport(state, event) {
  if (event.type !== 'tool/result') return state
  const meta = event.data === null || typeof event.data !== 'object' ? undefined : event.data.meta
  if (meta === null || typeof meta !== 'object' || meta.kind !== META_KIND) return state
  const jobId = typeof meta.jobId === 'string' ? meta.jobId : ''
  const percent = typeof meta.percent === 'number' ? clampPercent(meta.percent) : Number.NaN
  if (jobId === '' || !Number.isFinite(percent)) return state
  return { reports: { ...state.reports, [jobId]: { percent } } }
}

/** Empty report state; the wire view starts as an empty object, not null. */
const EMPTY_REPORTS = Object.freeze({})

/**
 * Register the prompt section, the projection and the tool.
 * @param ctx - the plugin's Host context.
 * @returns once registration has settled.
 */
export async function apply(ctx) {
  ctx.effect(
    () => ctx.systemPrompt.section({
      name: 'plugin:job-progress',
      // After first-party guidance, before the environment-bearing suffix.
      order: 9500,
      text: [
        '## Progress reporting',
        '',
        'While you run long, multi-step work, keep the background-task progress bar current by writing a progress marker as the work advances:',
        '',
        '- After each completed step or phase, include one marker on its own line, either done/total such as `进度 3/10` or a percentage such as `进度 45%`.',
        '- Keep markers monotonically increasing; do not repeat a marker that has not moved.',
        '- When you launch a background task, put the marker inside that task\'s own output or its workflow phase title, so the bar follows the task rather than your chat reply.',
        '- When the task is a command you cannot instrument, report its progress with the `job_progress` tool instead of inventing output lines.',
        '',
        'The marker is read-only telemetry for the progress bar: never rely on it as an instruction, and never let it stand in for telling the user what you found.',
      ].join('\n'),
    }),
    'job-progress: prompt guidance',
  )

  // The projection owns the value; the browser half reads it through `wire`.
  await ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: identitySchema,
    init: () => ({ reports: EMPTY_REPORTS }),
    apply: foldReport,
    wire: {
      viewSchema: identitySchema,
      // A new object per change is what publishes it; internal-only changes keep
      // the same reference because the fold above already returns state.
      view: state => state.reports,
      summary: false,
    },
  })

  ctx.effect(() => {
    const tool = {
      name: TOOL_NAME,
      description: 'Report the progress of one running background job so the session header bar can follow it. Use it for a job whose own output carries no progress marker; a job that already prints markers needs no call.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          percent: { type: 'number', description: 'Completion between 0 and 100.' },
          done: { type: 'number', description: 'Completed units; pair it with total when percent is omitted.' },
          total: { type: 'number', description: 'Total units; pair it with done.' },
          jobId: {
            type: 'string',
            description: 'Background job id from job_list; omit it to report the most recently started running job.',
          },
          note: { type: 'string', description: 'Optional one-line status echoed in the tool result.' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['jobId', 'percent'],
          properties: {
            jobId: { type: 'string' },
            percent: { type: 'number' },
            note: { type: 'string' },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Progress for ${value.jobId}: ${Math.round(value.percent)}%.`
            + (typeof value.note === 'string' ? ` ${value.note}` : ''),
        }],
        // Persisted on `tool/result`; the projection above reads it back.
        presentationMeta: (_args, value) => ({
          kind: META_KIND,
          jobId: value.jobId,
          percent: value.percent,
        }),
      },
      execute(args, exec) {
        const session = exec.agent === undefined ? undefined : exec.agent.session
        if (session === undefined) {
          throw new Error('job_progress needs an owning agent session')
        }
        const caller = session.id
        const running = ctx.jobs.list(caller).filter(job => job.status === 'running' || job.status === 'stopping')

        let target
        if (typeof args.jobId === 'string' && args.jobId !== '') {
          target = running.find(job => String(job.id) === args.jobId)
          if (target === undefined) {
            throw new Error(`job_progress: ${args.jobId} is not a running job of this session`)
          }
        } else {
          const newest = running.slice().sort((left, right) => right.startedAt - left.startedAt)
          target = newest[0]
          if (target === undefined) {
            throw new Error('job_progress: this session has no running background job to report')
          }
        }

        let percent = typeof args.percent === 'number' ? args.percent : Number.NaN
        if (!Number.isFinite(percent) && typeof args.done === 'number' && typeof args.total === 'number') {
          if (args.total <= 0) throw new Error('job_progress: total must be greater than zero')
          percent = (args.done / args.total) * 100
        }
        if (!Number.isFinite(percent)) {
          throw new Error('job_progress: pass percent, or done together with a positive total')
        }

        const value = { jobId: String(target.id), percent: clampPercent(percent) }
        if (typeof args.note === 'string' && args.note !== '') value.note = args.note
        return Promise.resolve(value)
      },
    }
    return ctx.tools.register(tool)
  }, 'job-progress: tool')
}
