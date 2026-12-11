/**
 * Browser half of the background-task progress bar: one session-header action,
 * ordered right after the shipped job-list trigger (order 20), that shows one
 * bar over every live background job — the average of the figures those jobs
 * publish, plus a count when there is more than one — and opens a small list
 * with one line per task when clicked. When the session falls quiet the control
 * becomes a finished card for ten seconds.
 *
 * The shipped job list keeps its own entry: this plugin only adds a sibling
 * control, it never renders or replaces the host's list.
 *
 * Figures come from each task's own output: the control observes the job's
 * non-consuming output stream through `ctx.jobs.observe` and scans the tail for
 * a progress marker (`3/10`, `45%`), falling back to the job's published
 * `progress` line. Nothing here mutates job state, and the model's consuming
 * `job_output` cursor is never touched.
 */
window.__ModuleLoader__.load({
  id: '@local/job-progress',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useMemo, useRef, useState } = React;

    /**
     * The per-task list is portaled to the body so no header clipping can cut
     * it. When this client build exposes no `react-dom` entry the control
     * renders the list in place instead.
     */
    let createPortal = null;
    try {
      const dom = require('react-dom');
      createPortal = typeof dom.createPortal === 'function' ? dom.createPortal : null;
    } catch (error) {
      createPortal = null;
    }

    const NS = 'jobProgress';
    /** Shared empty roster, so a job-less session keeps one array identity. */
    const NO_JOBS = Object.freeze([]);
    /** How much output tail to scan for a progress marker. */
    const TAIL_CHARS = 4096;
    /** A marker ratio above this is treated as noise (dates, version strings). */
    const MAX_RATIO_TOTAL = 1000;
    /** How long the finished card stays up after the followed job settles. */
    const FINISH_HOLD_MS = 10_000;
    /** How long a roster row may claim to run after its stream already ended. */
    const STALE_GRACE_MS = 1_200;

    const ANIM_MS = 260;
    const EASE = 'cubic-bezier(.4,0,.2,1)';
    const EXIT_LAG = 40;
    const EXIT_MS = 220;
    const UNMOUNT_MS = EXIT_LAG + EXIT_MS + 60;
    /**
     * Windows' "show animations" toggle off makes Chromium report
     * `prefers-reduced-motion: reduce` here, so the shimmer normally never plays
     * on this host. Set false to keep it out of the reduce path.
     */
    const HONOR_REDUCED_MOTION = true;

    const REDUCED_MOTION_CSS = [
      '@media (prefers-reduced-motion:reduce){',
      '.dsh-jp-inner{transform:none}',
      '.dsh-jp-fill[data-live]::after{display:none}',
      '.dsh-jp-value,.dsh-jp-icon{animation:none}}',
    ].join('');

    const STYLE = [
      // A sibling of the host's job button: it keeps its own box and its own
      // click, so nothing here clips or reshapes the host control.
      '.dsh-jp{position:relative;display:inline-flex;align-items:center;flex:none;width:auto;',
      'transition:width ' + ANIM_MS + 'ms ' + EASE + ',opacity ' + ANIM_MS + 'ms ' + EASE + '}',
      '.dsh-jp[data-phase="exit"]{width:0;opacity:0;overflow:hidden;',
      'transition:width ' + EXIT_MS + 'ms ' + EASE + ' ' + EXIT_LAG + 'ms,',
      'opacity ' + EXIT_MS + 'ms ' + EASE + ' ' + EXIT_LAG + 'ms}',
      '.dsh-jp-trigger{display:inline-flex;align-items:center;gap:6px;flex:none;min-height:28px;',
      'padding:3px 4px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;',
      'color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;',
      'font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer;',
      'transition:color 120ms ease,background 120ms ease}',
      '@media (hover:hover){.dsh-jp-trigger:hover{color:var(--dsw-alias-label-secondary);',
      'background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-jp-trigger:focus-visible{outline:1px solid var(--dsw-alias-border-selected)}',
      '.dsh-jp-trigger[aria-expanded="true"]{color:var(--dsw-alias-label-secondary);',
      'background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-jp-icon{flex:none;display:block}',
      // The figure. Geometry and colour are inline; these rules only carry the
      // decorations that cannot be expressed inline.
      '.dsh-jp-fill[data-live]::after{content:"";position:absolute;inset:0;',
      'background:linear-gradient(100deg,transparent 25%,',
      'color-mix(in srgb,var(--dsw-alias-bg-base) 60%,transparent) 50%,transparent 75%);',
      'transform:translateX(-100%);animation:dsh-jp-sweep 1.9s ' + EASE + ' infinite}',
      '@keyframes dsh-jp-sweep{0%{transform:translateX(-100%)}60%,100%{transform:translateX(100%)}}',
      '.dsh-jp-fill[data-indeterminate]{animation:dsh-jp-slide 1.5s ' + EASE + ' infinite}',
      '@keyframes dsh-jp-slide{0%{transform:translateX(-100%)}100%{transform:translateX(264%)}}',
      '.dsh-jp-value{animation:dsh-jp-pop 260ms ' + EASE + '}',
      '@keyframes dsh-jp-pop{from{opacity:.3;transform:translateY(3px)}to{opacity:1;transform:none}}',
      '.dsh-jp-more{flex:none;padding:0 4px;border-radius:var(--dsw-radius-xs);',
      'background:var(--dsw-alias-fill-l2);color:var(--dsw-alias-label-tertiary);',
      'font-size:10px;line-height:14px}',
      // Finished card.
      '.dsh-jp-state{display:inline-flex;align-items:center;gap:5px;flex:none}',
      '.dsh-jp-mark{flex:none;display:block;animation:dsh-jp-mark-in 320ms ' + EASE + '}',
      '@keyframes dsh-jp-mark-in{from{opacity:0;transform:scale(.55)}to{opacity:1;transform:none}}',
      '.dsh-jp-mark[data-status="completed"]{color:var(--dsw-alias-state-success-primary)}',
      '.dsh-jp-mark[data-status="failed"]{color:var(--dsw-alias-state-error-primary)}',
      '.dsh-jp-mark[data-status="killed"]{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-label-tertiary))}',
      '.dsh-jp-state-text{flex:none;color:var(--dsw-alias-label-secondary)}',
      // The per-task list.
      '.dsh-jp-menu{position:fixed;z-index:200;box-sizing:border-box;display:flex;flex-direction:column;',
      'gap:1px;min-width:250px;max-width:min(400px,calc(100vw - 24px));max-height:min(320px,60vh);',
      'overflow:auto;padding:5px;border-radius:var(--dsw-radius-md);',
      // `--dsw-alias-bg-elevated` renders see-through under this theme, so the
      // panel sits on the opaque page colour and draws its own elevation.
      'border:0.5px solid var(--dsw-alias-border-l2,#ddd);',
      'background:var(--dsw-alias-bg-base,#ffffff);',
      'box-shadow:var(--dsw-elevation-prominent,0 8px 24px rgba(0,0,0,.18));',
      'color:var(--dsw-alias-label-primary,#111);font-size:11px;line-height:18px;',
      'font-variant-numeric:tabular-nums;transform-origin:top right;',
      'animation:dsh-jp-menu-in 180ms ' + EASE + '}',
      '@keyframes dsh-jp-menu-in{from{opacity:0;transform:translateY(-4px) scale(.97)}to{opacity:1;transform:none}}',
      '.dsh-jp-row{display:flex;align-items:center;gap:6px;padding:3px 5px;min-width:0;',
      'border-radius:var(--dsw-radius-sm);animation:dsh-jp-row-in 200ms ' + EASE + ' both}',
      '@keyframes dsh-jp-row-in{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:none}}',
      '.dsh-jp-row-label{flex:1;min-width:0;overflow:hidden;font-family:var(--dsw-font-mono);',
      'white-space:nowrap;text-overflow:ellipsis}',
      '.dsh-jp-row-fill{display:block;height:100%;border-radius:999px;transform-origin:left center;',
      'animation:dsh-jp-row-grow 380ms ' + EASE + ' both}',
      '@keyframes dsh-jp-row-grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}',
      '.dsh-jp-row-value{flex:none;min-width:34px;text-align:right;',
      'color:var(--dsw-alias-label-tertiary)}',
      '@media (hover:hover){.dsh-jp:hover{color:var(--dsw-alias-label-secondary)}}',
      ...(HONOR_REDUCED_MOTION ? [REDUCED_MOTION_CSS] : []),
    ].join('');

    const zh = {
      label: '后台任务进度',
      running: '运行中',
      value: '{percent}%',
      tasks: '{count} 个任务',
      expand: '查看 {count} 个运行中任务的进度',
      done: '完成',
      fail: '失败',
      cancel: '已取消',
    };

    const en = {
      label: 'Background task progress',
      running: 'Running',
      value: '{percent}%',
      tasks: '{count} tasks',
      expand: 'Show the progress of {count} running tasks',
      done: 'Done',
      fail: 'Failed',
      cancel: 'Cancelled',
    };

    /** Keep a percentage inside the bar's own range. */
    function clampPercent(value) {
      return Math.min(100, Math.max(0, value));
    }

    /** The character after a match, used to reject date-like ratios. */
    function charAfter(text, index) {
      return index >= text.length ? '' : text[index];
    }

    /**
     * Read the last progress marker in a piece of task output.
     * @param text - raw output (or a progress line) to scan.
     * @returns a percentage, or null when the text carries no usable marker.
     */
    function lastMarker(text) {
      if (typeof text !== 'string' || text === '') return null;
      const tail = text.length > TAIL_CHARS ? text.slice(-TAIL_CHARS) : text;
      let bestIndex = -1;
      let bestValue = null;

      for (const match of tail.matchAll(/(\d{1,3}(?:\.\d+)?)\s*[%％]/g)) {
        const value = Number.parseFloat(match[1]);
        if (!Number.isFinite(value)) continue;
        bestIndex = match.index;
        bestValue = clampPercent(value);
      }

      for (const match of tail.matchAll(/(\d{1,4})\s*\/\s*(\d{1,4})/g)) {
        if (match.index < bestIndex) continue;
        const done = Number.parseInt(match[1], 10);
        const total = Number.parseInt(match[2], 10);
        if (!Number.isFinite(done) || !Number.isFinite(total)) continue;
        if (total <= 0 || total > MAX_RATIO_TOTAL || done > total) continue;
        if (charAfter(tail, match.index + match[0].length) === '/') continue;
        bestIndex = match.index;
        bestValue = clampPercent((done / total) * 100);
      }

      return bestValue;
    }

    /** A job the control still counts as live. */
    function isLive(job) {
      return job.status === 'running' || job.status === 'stopping';
    }

    /** The finish mark for one terminal status. */
    function statusMark(status) {
      const common = {
        className: 'dsh-jp-mark',
        viewBox: '0 0 12 12',
        width: 12,
        height: 12,
        'data-status': status,
        'aria-hidden': true,
      };
      if (status === 'failed') {
        return h('svg', common, h('path', {
          d: 'M3 3 9 9M9 3 3 9', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.6, strokeLinecap: 'round',
        }));
      }
      if (status === 'killed') {
        return h('svg', common, h('rect', { x: 3, y: 3, width: 6, height: 6, rx: 1, fill: 'currentColor' }));
      }
      return h('svg', common, h('path', {
        d: 'M2.3 6.4 4.9 9 9.7 3.4', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
      }));
    }

    /**
     * Presence for an element that must animate both ways.
     * @param visible - whether the control should be on screen.
     * @returns the phase to paint, or null when nothing is mounted.
     */
    function usePresence(visible) {
      const [mounted, setMounted] = useState(visible);
      const [entering, setEntering] = useState(true);

      useEffect(() => {
        if (visible === mounted) return;
        if (visible) {
          setMounted(true);
          setEntering(true);
          return;
        }
        const timer = setTimeout(() => { setMounted(false) }, UNMOUNT_MS);
        return () => { clearTimeout(timer) };
      }, [mounted, visible]);

      useEffect(() => {
        if (!mounted || !entering) return;
        let inner = 0;
        const outer = requestAnimationFrame(() => {
          inner = requestAnimationFrame(() => { setEntering(false) });
        });
        return () => {
          cancelAnimationFrame(outer);
          if (inner !== 0) cancelAnimationFrame(inner);
        };
      }, [mounted, entering]);

      if (!mounted) return null;
      return visible ? (entering ? 'enter' : 'live') : 'exit';
    }

    /**
     * One header control for this session's background tasks. It sits beside the
     * shipped job button and never renders or replaces the host's own list.
     * @param props - the slot runtime (session), the jobs observable, the roster
     *   and observation controls, and the namespace translator.
     * @returns the bar, its per-task list, or the finished card.
     */
    function JobProgressBar({ sessionId, useJobs, watchRows, observe, t }) {
      const rows = useJobs(state => state.rows[sessionId]) ?? NO_JOBS;
      const observed = useJobs(state => state.observed);

      const actions = useRef(null);
      actions.current = { watchRows, observe };

      useEffect(() => actions.current.watchRows(sessionId), [sessionId]);

      const tracked = useRef(null);
      const stale = useRef(null);
      if (stale.current === null) stale.current = new Set();
      const grace = useRef({ key: '', timer: 0 });
      const [staleVersion, setStaleVersion] = useState(0);
      const [finished, setFinished] = useState(null);
      const [open, setOpen] = useState(false);
      const [anchor, setAnchor] = useState(null);
      const root = useRef(null);

      /** Every live job that has not been proven stale, newest first. */
      const running = useMemo(() => {
        const list = [];
        for (const job of rows) {
          if (!isLive(job)) continue;
          const id = String(job.id);
          if (stale.current.has(id)) continue;
          const view = observed[id];
          if (view !== undefined && view.streaming === false) continue;
          list.push(job);
        }
        list.sort((left, right) => right.startedAt - left.startedAt);
        return list;
      }, [rows, observed, staleVersion]);

      /** One job's figure: its own output first, then its published progress line. */
      const figureOf = (job) => {
        const view = observed[String(job.id)];
        const text = view === undefined ? '' : view.text;
        return lastMarker(text) ?? lastMarker(job.progress);
      };

      const figures = running.map(figureOf).filter(value => value !== null);
      const aggregate = figures.length === 0
        ? null
        : Math.round(figures.reduce((sum, value) => sum + value, 0) / figures.length);
      const followedKey = running.length === 0 ? '' : String(running[0].id);

      // While the list is open every row needs its own figure; closed, only the
      // followed job does.
      const watchSignature = (open ? running.map(job => String(job.id)) : (followedKey === '' ? [] : [followedKey]))
        .join('|');
      useEffect(() => {
        if (watchSignature === '') return;
        const stops = watchSignature.split('|').map(id => actions.current.observe(sessionId, id));
        return () => { for (const stop of stops) stop() };
      }, [sessionId, watchSignature]);

      useEffect(() => {
        if (followedKey === '') return;
        tracked.current = { id: followedKey, status: 'running' };
      }, [followedKey]);

      // A live row whose stream already ended only becomes stale if the roster
      // has not caught up within the grace period.
      useEffect(() => {
        const key = followedKey;
        const view = key === '' ? undefined : observed[key];
        const ended = view !== undefined && view.streaming === false;
        const state = grace.current;
        if (state.key === key && ended) return;
        if (state.timer !== 0) clearTimeout(state.timer);
        grace.current = { key, timer: 0 };
        if (!ended || key === '' || stale.current.has(key)) return;
        const timer = setTimeout(() => {
          grace.current = { key, timer: 0 };
          stale.current.add(key);
          setStaleVersion(version => version + 1);
        }, STALE_GRACE_MS);
        grace.current = { key, timer };
      }, [followedKey, observed]);

      useEffect(() => () => {
        if (grace.current.timer !== 0) clearTimeout(grace.current.timer);
      }, []);

      // The followed job left the live set: hold a finished card for ten seconds.
      useEffect(() => {
        const following = tracked.current;
        if (following === null || following.status !== 'running') return;
        const row = rows.find(job => String(job.id) === following.id);
        if (row === undefined || isLive(row)) return;
        tracked.current = { id: following.id, status: row.status };
        setFinished({ status: row.status, label: row.label, expiresAt: Date.now() + FINISH_HOLD_MS });
      }, [rows]);

      useEffect(() => {
        if (finished === null) return;
        const left = finished.expiresAt - Date.now();
        if (left <= 0) {
          setFinished(null);
          return;
        }
        const timer = setTimeout(() => { setFinished(null) }, left);
        return () => { clearTimeout(timer) };
      }, [finished]);

      // The list follows the work: it closes when nothing is live any more.
      useEffect(() => {
        if (running.length === 0 && open) setOpen(false);
      }, [running.length, open]);

      // Outside press or Escape dismisses the list.
      useEffect(() => {
        if (!open) return;
        const dismiss = (event) => {
          if (root.current !== null && root.current.contains(event.target)) return;
          setOpen(false);
        };
        const escape = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return;
          event.preventDefault();
          setOpen(false);
        };
        document.addEventListener('pointerdown', dismiss, true);
        document.addEventListener('keydown', escape);
        return () => {
          document.removeEventListener('pointerdown', dismiss, true);
          document.removeEventListener('keydown', escape);
        };
      }, [open]);

      // What the control paints. Live work wins; otherwise the finished card.
      let data = null;
      if (running.length > 0) {
        data = {
          kind: 'live',
          count: running.length,
          percent: aggregate === null ? 0 : aggregate,
          indeterminate: aggregate === null,
        };
      } else if (finished !== null && finished.expiresAt > Date.now()) {
        data = { kind: 'done', status: finished.status };
      }

      const lastPainted = useRef(null);
      if (data !== null) lastPainted.current = data;
      const view = data === null ? lastPainted.current : data;
      const phase = usePresence(data !== null);

      if (phase === null || view === null) return null;

      const figure = view.kind === 'done'
        ? (view.status === 'completed' ? t('done') : view.status === 'failed' ? t('fail') : t('cancel'))
        : view.indeterminate ? t('running') : t('value', { percent: view.percent });
      const title = view.kind === 'done'
        ? figure
        : view.count > 1 ? t('expand', { count: view.count }) : t('label');

      const toggle = () => {
        if (view.kind !== 'live') return;
        if (open) {
          setOpen(false);
          return;
        }
        const el = root.current;
        const rect = el === null ? null : el.getBoundingClientRect();
        setAnchor(rect === null ? null : { top: rect.bottom + 6, right: Math.max(12, window.innerWidth - rect.right) });
        setOpen(true);
      };

      const inner = view.kind === 'done'
        ? h('span', { className: 'dsh-jp-state' }, statusMark(view.status),
          h('span', { className: 'dsh-jp-state-text' }, figure))
        : [
          // Inline geometry and colour: the bar must show even if part of the
          // injected stylesheet does not apply.
          h('span', {
            key: 'track',
            style: {
              display: 'block', flex: '0 0 auto', width: '96px', height: '6px',
              borderRadius: '999px', background: 'var(--dsw-alias-border-l2, #d5d7da)',
              overflow: 'hidden',
            },
          },
          h('span', {
            className: 'dsh-jp-fill',
            ...(view.indeterminate ? { 'data-indeterminate': '' } : { 'data-live': '' }),
            style: {
              display: 'block', height: '100%',
              width: view.indeterminate ? '38%' : `${view.percent}%`,
              borderRadius: '999px', background: 'var(--dsw-alias-brand-primary, #111)',
              transition: 'width 320ms cubic-bezier(.4,0,.2,1)',
            },
          })),
          h('span', {
            key: 'value',
            className: 'dsh-jp-value',
            style: { flex: '0 0 auto', minWidth: '26px', textAlign: 'right', color: 'var(--dsw-alias-label-secondary)' },
          }, figure),
          running.length > 1
            ? h('span', { key: 'more', className: 'dsh-jp-more' }, '\u00d7' + running.length)
            : null,
        ];

      const list = open && view.kind === 'live' && anchor !== null
        ? h(
          'div',
          {
            className: 'dsh-jp-menu',
            role: 'group',
            'aria-label': t('label'),
            style: { top: `${anchor.top}px`, right: `${anchor.right}px` },
          },
          running.map((job, index) => {
            const value = figureOf(job);
            return h(
              'div',
              {
                className: 'dsh-jp-row',
                key: String(job.id),
                style: { animationDelay: `${Math.min(index, 6) * 30}ms` },
              },
              h('span', { className: 'dsh-jp-row-label', title: job.label }, job.label),
              h('span', {
                style: {
                  display: 'block', flex: '0 0 auto', width: '72px', height: '5px',
                  borderRadius: '999px', background: 'var(--dsw-alias-border-l2, #d5d7da)',
                  overflow: 'hidden',
                },
              },
              h('span', {
                className: 'dsh-jp-row-fill',
                style: {
                  width: `${value === null ? 38 : value}%`, opacity: value === null ? 0.4 : 1,
                  background: 'var(--dsw-alias-brand-primary, #111)',
                },
              })),
              h('span', { className: 'dsh-jp-row-value' },
                value === null ? t('running') : t('value', { percent: Math.round(value) })),
            );
          }),
        )
        : null;

      return h(
        React.Fragment,
        null,
        h('style', { key: 'style' }, STYLE),
        h(
          'div',
          { key: 'control', ref: root, className: 'dsh-jp', 'data-phase': phase },
          h(
            'button',
            {
              type: 'button',
              className: 'dsh-jp-trigger',
              'aria-expanded': open,
              'aria-label': title,
              onClick: toggle,
            },
            inner,
          ),
        ),
        list === null ? null : createPortal === null ? list : createPortal(list, document.body),
      );
    }

    return {
      inject: ['slots', 'jobs', 'locale'],
      apply(ctx) {
        ctx.effect(
          () => ctx.locale.register(NS, { zh, en }),
          'job-progress: dictionaries',
        );
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          // Its own cell, right after the shipped job button (order 20): the
          // host list keeps rendering itself, this control sits beside it.
          id: 'job-progress',
          order: 21,
          locale: NS,
          inject: () => ({
            hooks: { jobs: ctx.jobs.state },
            watchRows: (sessionId) => ctx.jobs.watchRows(sessionId),
            observe: (sessionId, id) => ctx.jobs.observe(sessionId, id),
          }),
        }, JobProgressBar));
      },
    };
  },
});
