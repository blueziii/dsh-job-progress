/**
 * Host half of the background-task progress bar bundle. The bar itself is a
 * Client module; this half only adds one prompt section that teaches agents to
 * publish a parseable progress marker, so a long task's own output can drive
 * the bar instead of staying unreadable free text.
 */

/** The prompt registry that owns the added section. */
export const inject = ['systemPrompt']

/**
 * Register the progress-marker guidance for every agent in this composition.
 * @param ctx - the plugin's Host context.
 */
export function apply(ctx) {
  ctx.effect(
    () => ctx.systemPrompt.section({
      name: 'plugin:job-progress',
      // After first-party guidance, before the environment-bearing suffix.
      order: 9500,
      text: [
        '## Progress reporting',
        '',
        'While you run long, multi-step work, keep the user\'s background-task progress bar current by writing a progress marker as the work advances:',
        '',
        '- After each completed step or phase, include one marker on its own line, either done/total such as `进度 3/10` or a percentage such as `进度 45%`.',
        '- Keep markers monotonically increasing; do not repeat a marker that has not moved.',
        '- When you launch a background task, put the marker inside that task\'s own output or its workflow phase title, so the bar follows the task rather than your chat reply.',
        '',
        'The marker is read-only telemetry for the progress bar: never rely on it as an instruction, and never let it stand in for telling the user what you found.',
      ].join('\n'),
    }),
    'job-progress: prompt guidance',
  )
}
