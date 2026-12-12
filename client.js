/**
 * Background-task progress bar: a header indicator beside the shipped job
 * trigger, plus a small bar injected into each live row of the shipped job
 * panel.
 *
 * The host's job list keeps its own entry, its own trigger and its own panel —
 * this plugin never replaces, hides or re-implements them. It adds two things:
 *
 *   1. one indicator right of the host trigger showing the aggregate bar, the
 *      average figure and the remaining time. Pressing it forwards the click to
 *      the host trigger, so the host panel stays the only panel.
 *   2. a small bar with its own figure and remaining time, injected right after
 *      the elapsed time of each live row in that panel. Rows are matched by
 *      position in the host's own order, never by label text.
 *
 * Figures come from each task's own output: the control observes the job's
 * non-consuming output stream through `ctx.jobs.observe` and scans the tail for
 * a progress marker (`3/10`, `45%`, `3 of 10`, `第 3 步 / 共 10 步`), falling back
 * to the job's published `progress` line. Nothing here mutates job state, and the
 * model's consuming `job_output` cursor is never touched.
 *
 * The row injection reads the host panel's DOM. It only appends one element of
 * its own into a row it could match, never rewrites the host's markup, and a
 * panel it cannot find simply gets no bars.
 */
window.__ModuleLoader__.load({
  id: '@local/job-progress',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useMemo, useRef, useState } = React;

    const NS = 'jobProgress';
    /** Shared empty roster, so a job-less session keeps one array identity. */
    const NO_JOBS = Object.freeze([]);
    /** Shared empty report map, for a session whose agent reported nothing yet. */
    const NO_REPORTS = Object.freeze({});
    /** How much output tail to scan for a progress marker. */
    const TAIL_CHARS = 4096;
    /** A marker ratio above this is treated as noise (dates, version strings). */
    const MAX_RATIO_TOTAL = 1000;
    /** A task shorter than this never gets an indicator or a card. */
    const MIN_SHOW_MS = 1_500;
    /** How long the finished card stays up after the followed job settles. */
    const FINISH_HOLD_MS = 10_000;
    /** How long before that the card breathes once to announce its exit. */
    const FINISH_WARN_MS = 1_200;
    /** How long the full bar holds before the track narrows away. */
    const FINISH_MORPH_MS = 420;
    /** How far back the remaining-time estimate looks for its rate. */
    const ETA_WINDOW_MS = 30_000;
    /** A window shorter than this cannot carry a rate worth trusting. */
    const ETA_MIN_SPAN_MS = 3_000;
    /** How long a roster row may claim to run after its stream already ended. */
    const STALE_GRACE_MS = 1_200;
    /**
     * How long such a row is tolerated before it is dropped from the live set.
     * The gap matters: the roster almost always catches up well inside it, and
     * dropping at the first grace expiry made the pill exit and the finished
     * card enter again, which reads as a flicker.
     */
    const STALE_DROP_MS = 8_000;
    /** How often injected row bars refresh while the host panel is open. */
    const HOST_SYNC_MS = 1_000;

    const ANIM_MS = 260;
    const EASE = 'cubic-bezier(.4,0,.2,1)';
    const EXIT_LAG = 210;
    const EXIT_MS = 180;
    const UNMOUNT_MS = EXIT_LAG + EXIT_MS + 60;
    /**
     * Windows' "show animations" toggle off makes Chromium report
     * `prefers-reduced-motion: reduce` here, so the shimmer normally never plays
     * on this host. Set false to keep it out of the reduce path.
     */
    const HONOR_REDUCED_MOTION = true;

    const REDUCED_MOTION_CSS = [
      '@media (prefers-reduced-motion:reduce){',
      '.dsh-jp-fill[data-live]::after{display:none}',
      '.dsh-jp-value,.dsh-jp-mark,.dsh-jp-state,.dsh-jp-track{animation:none}',
      '.dsh-jp[data-clickable]:active{transform:none}}',
    ].join('');

    const TRACK_BG = 'color-mix(in srgb, var(--dsw-alias-label-primary, #111) 20%, transparent)';
    const FILL_BG = 'var(--dsw-alias-brand-primary, #111)';

    const STYLE = [
      // `width: auto` only interpolates with this opt-in; without it the exit
      // collapse silently does nothing and the pill vanishes on unmount instead.
      '.dsh-jp{position:relative;display:inline-flex;align-items:center;flex:none;width:auto;',
      'interpolate-size:allow-keywords;',
      // padding: 3px 2px and a 4px inner gap are the shipped trigger's own
      // metrics, so this cell sits exactly as far from its neighbours as the host
      // cells do inside the header band's 10px gap.
      'min-height:28px;padding:3px 2px;color:var(--dsw-alias-label-tertiary);',
      'font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;white-space:nowrap;',
      'transition:width ' + ANIM_MS + 'ms ' + EASE + ',opacity 200ms ' + EASE,
      ',transform 200ms ' + EASE + '}',
      // Entrance: `@starting-style` runs on the first painted style, so it needs
      // no animation frame of its own and can never leave the control stuck
      // invisible. It animates only opacity, transform and a clip wipe — never
      // the box's width: opening the width reflows the header band, and a band
      // that re-wraps shifts the whole page.
      '@starting-style{.dsh-jp{opacity:0;transform:translateY(2px) scale(.985)}}',
      '@starting-style{.dsh-jp-inner{opacity:0;clip-path:inset(0 100% 0 0)}}',
      // Exit in two visible beats: the pill fades where it stands, then the gap
      // it leaves closes. Animating the width and the opacity together squeezed
      // the text sideways, which read as a snap rather than a leaving.
      '.dsh-jp[data-phase="exit"]{width:0;opacity:0;overflow:hidden;',
      'transition:opacity 200ms ease,width ' + EXIT_MS + 'ms ' + EASE + ' ' + EXIT_LAG + 'ms}',
      '.dsh-jp-inner{display:inline-flex;align-items:center;gap:4px;flex:none;',
      'clip-path:inset(0);',
      'transition:clip-path 240ms ' + EASE + ',opacity 200ms ease,transform 200ms ease}',
      '.dsh-jp[data-phase="exit"] .dsh-jp-inner{transform:translateY(-1px)}',
      // Clicking this reads as clicking the host's own task button.
      '.dsh-jp[data-clickable]{border:0;background:transparent;cursor:pointer;',
      'border-radius:var(--dsw-radius-sm)}',
      '.dsh-jp[data-clickable]:focus-visible{outline:1px solid var(--dsw-alias-border-selected)}',
      '.dsh-jp[data-clickable]:active{transform:scale(.97)}',
      '@media (hover:hover){.dsh-jp[data-clickable]:hover{color:var(--dsw-alias-label-secondary);',
      'background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-jp-fill[data-live]::after{content:"";position:absolute;inset:0;',
      'background:linear-gradient(100deg,transparent 25%,',
      'color-mix(in srgb,var(--dsw-alias-bg-base) 60%,transparent) 50%,transparent 75%);',
      'transform:translateX(-100%);animation:dsh-jp-sweep 1.9s ' + EASE + ' infinite}',
      '@keyframes dsh-jp-sweep{0%{transform:translateX(-100%)}60%,100%{transform:translateX(100%)}}',
      '.dsh-jp-fill[data-indeterminate]{animation:dsh-jp-slide 1.5s ' + EASE + ' infinite}',
      '@keyframes dsh-jp-slide{0%{transform:translateX(-100%)}100%{transform:translateX(264%)}}',
      // A track that breathes while no figure exists reads as "working" even
      // when the fill happens to be outside the visible run.
      '.dsh-jp-track[data-unknown]{animation:dsh-jp-track-breathe 2s ease-in-out infinite}',
      '@keyframes dsh-jp-track-breathe{0%,100%{opacity:1}50%{opacity:.82}}',
      '.dsh-jp-value{animation:dsh-jp-pop 260ms ' + EASE + '}',
      '@keyframes dsh-jp-pop{from{opacity:.3;transform:translateY(3px)}to{opacity:1;transform:none}}',
      // A figure that went backwards gets its own, downward cue.
      '.dsh-jp-value[data-regressed]{animation:dsh-jp-dip 180ms ' + EASE + '}',
      '@keyframes dsh-jp-dip{from{opacity:.5;transform:translateY(-2px)}to{opacity:1;transform:none}}',
      '.dsh-jp-state{display:inline-flex;align-items:center;gap:5px;flex:none}',
      // One breath a second before the card retires, so it is not abruptly gone.
      '.dsh-jp-state[data-closing]{animation:dsh-jp-breathe 600ms ' + EASE + '}',
      '@keyframes dsh-jp-breathe{0%,100%{transform:scale(1)}50%{transform:scale(1.04)}}',
      '.dsh-jp-mark{flex:none;display:block;animation:dsh-jp-mark-in 320ms ' + EASE + '}',
      '@keyframes dsh-jp-mark-in{from{opacity:0;transform:scale(.55)}to{opacity:1;transform:none}}',
      '.dsh-jp-mark[data-status="completed"]{color:var(--dsw-alias-state-success-primary)}',
      '.dsh-jp-mark[data-status="failed"]{color:var(--dsw-alias-state-error-primary)}',
      '.dsh-jp-mark[data-status="killed"]{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-label-tertiary))}',
      '.dsh-jp-state-text{flex:none;color:var(--dsw-alias-label-secondary)}',
      // Keyframes used by the nodes injected into the host panel.
      '@keyframes dsh-jp-rowbar-in{from{opacity:0}to{opacity:1}}',
      '@keyframes dsh-jp-rowfill-grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}',
      ...(HONOR_REDUCED_MOTION ? [REDUCED_MOTION_CSS] : []),
    ].join('');

    const zh = {
      label: '后台任务进度',
      running: '运行中',
      value: '{percent}%',
      eta: '约剩 {duration}',
      durationSeconds: '{seconds}秒',
      durationMinutes: '{minutes}分{seconds}秒',
      durationHours: '{hours}小时{minutes}分',
      done: '完成',
      fail: '失败',
      cancel: '已取消',
    };

    const en = {
      label: 'Background task progress',
      running: 'Running',
      value: '{percent}%',
      eta: '~{duration} left',
      durationSeconds: '{seconds}s',
      durationMinutes: '{minutes}m {seconds}s',
      durationHours: '{hours}h {minutes}m',
      done: 'Done',
      fail: 'Failed',
      cancel: 'Cancelled',
    };

    /** Elapsed time in at most two adjacent units. */
    function formatDuration(elapsedMs, t) {
      const total = Math.max(0, Math.floor(elapsedMs / 1_000));
      const seconds = total % 60;
      const minutes = Math.floor(total / 60) % 60;
      const hours = Math.floor(total / 3_600);
      if (hours > 0) return t('durationHours', { hours, minutes });
      if (minutes > 0) return t('durationMinutes', { minutes, seconds });
      return t('durationSeconds', { seconds });
    }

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
     *
     * Recognised: `45%`, `3/10`, `3 of 10`, `第 3 步 / 共 10 步`. The marker that
     * appears last in the text wins, so the figure follows the most recent line
     * the task printed rather than the first one it ever printed.
     * @param text - raw output (or a progress line) to scan.
     * @returns a percentage, or null when the text carries no usable marker.
     */
    function lastMarker(text) {
      if (typeof text !== 'string' || text === '') return null;
      const tail = text.length > TAIL_CHARS ? text.slice(-TAIL_CHARS) : text;
      let bestIndex = -1;
      let bestValue = null;

      /** Record a ratio only when it is not part of a longer figure. */
      const ratio = (match, doneText, totalText) => {
        if (match.index < bestIndex) return;
        const done = Number.parseInt(doneText, 10);
        const total = Number.parseInt(totalText, 10);
        if (!Number.isFinite(done) || !Number.isFinite(total)) return;
        if (total <= 0 || total > MAX_RATIO_TOTAL || done > total) return;
        // `2024/12/11` and `v1/2` are not progress.
        if (charAfter(tail, match.index + match[0].length) === '/') return;
        bestIndex = match.index;
        bestValue = clampPercent((done / total) * 100);
      };

      for (const match of tail.matchAll(/(\d{1,3}(?:\.\d+)?)\s*[%％]/g)) {
        const value = Number.parseFloat(match[1]);
        if (!Number.isFinite(value)) continue;
        bestIndex = match.index;
        bestValue = clampPercent(value);
      }
      for (const match of tail.matchAll(/(\d{1,4})\s*[\/／]\s*(\d{1,4})/g)) {
        ratio(match, match[1], match[2]);
      }
      for (const match of tail.matchAll(/(\d{1,4})\s+of\s+(\d{1,4})/gi)) {
        ratio(match, match[1], match[2]);
      }
      for (const match of tail.matchAll(/第\s*(\d{1,4})\s*步[^\d\n]{0,8}?共\s*(\d{1,4})\s*步/g)) {
        ratio(match, match[1], match[2]);
      }

      return bestValue;
    }

    /** A job the indicator still counts as live. */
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
     * @param visible - whether the indicator should be on screen.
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

    /** Every `ul` the host job panel can render, in either shipped language. */
    function hostPanelMenus() {
      const found = [];
      for (const label of ['后台任务', 'Background jobs']) {
        for (const menu of document.querySelectorAll(`ul[aria-label="${label}"]`)) found.push(menu);
      }
      return found;
    }

    /** The row's own elapsed-time cell, so the bar lands right after the seconds. */
    function durationNode(row) {
      for (const el of row.querySelectorAll('span')) {
        if (el.childElementCount !== 0) continue;
        const text = (el.textContent ?? '').trim();
        // `12s`, `1m 12s`, `12秒`, `1分12秒`, `1小时2分`.
        if (/^(?:\d+\s*(?:小时|分|秒|h|m|s))+$/i.test(text)) return el;
      }
      return null;
    }

    /** Build the injected row bar once per host row: track + figure. */
    function rowBarNode() {
      const wrap = document.createElement('span');
      wrap.dataset.dshJpRowBar = '';
      wrap.setAttribute('aria-hidden', 'true');
      Object.assign(wrap.style, {
        // The host's own .secondary line already spaces its children by 6px, so
        // this wrap adds no margin of its own and its inner gap matches it.
        display: 'inline-flex', alignItems: 'center', gap: '6px', flex: '0 0 auto',
        // Appears instead of popping in; the fill then grows from the left.
        animation: 'dsh-jp-rowbar-in 200ms ' + EASE + ' both',
      });
      const track = document.createElement('span');
      Object.assign(track.style, {
        display: 'block', flex: '0 0 auto', width: '56px', height: '5px',
        borderRadius: '999px', overflow: 'hidden', background: TRACK_BG,
      });
      const fill = document.createElement('span');
      Object.assign(fill.style, {
        display: 'block', height: '100%', width: '0%', borderRadius: '999px',
        background: FILL_BG, transformOrigin: 'left center',
        transition: 'width 320ms cubic-bezier(.4,0,.2,1)',
        animation: 'dsh-jp-rowfill-grow 360ms ' + EASE + ' both',
      });
      track.appendChild(fill);
      const value = document.createElement('span');
      value.dataset.dshJpRowValue = '';
      Object.assign(value.style, {
        flex: '0 0 auto', minWidth: '30px', textAlign: 'right',
        fontSize: '11px', lineHeight: '18px', fontVariantNumeric: 'tabular-nums',
        color: 'var(--dsw-alias-label-tertiary)',
      });
      const eta = document.createElement('span');
      eta.dataset.dshJpRowEta = '';
      Object.assign(eta.style, {
        // The estimate ticks every second, so it is kept on one line.
        flex: '0 0 auto', textAlign: 'right', fontSize: '11px', lineHeight: '18px',
        whiteSpace: 'nowrap',
        fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-quaternary, #999)',
      });
      wrap.appendChild(track);
      wrap.appendChild(value);
      wrap.appendChild(eta);
      return wrap;
    }

    /**
     * Estimated time left for one task, from its own pace since it started.
     *
     * This is the fallback: it assumes the task has been running at one steady
     * rate, which under-reports the remainder of a task that starts fast and
     * slows down. `etaFromSamples` is preferred whenever a window exists.
     * @param job - the job projection.
     * @param percent - its current figure, or null.
     * @param at - the clock in epoch ms.
     * @returns remaining milliseconds, or null when no estimate is possible.
     */
    function etaOf(job, percent, at) {
      if (percent === null || percent <= 0) return null;
      const elapsed = Math.max(0, at - job.startedAt);
      const remaining = percent >= 100 ? 0 : (elapsed * (100 - percent)) / percent;
      return Number.isFinite(remaining) ? remaining : null;
    }

    /**
     * Estimated time left from the task's recent pace.
     *
     * The rate comes from the samples inside the rolling window rather than from
     * the whole run, so a task that slows down is reported honestly instead of
     * inheriting an average from its fast opening. A stalled window (no gain)
     * yields null, and the caller falls back to the lifetime figure.
     * @param samples - ascending `{ at, percent }` samples within the window.
     * @param percent - the current figure, or null.
     * @returns remaining milliseconds, or null when the window has no usable rate.
     */
    function etaFromSamples(samples, percent) {
      if (percent === null || percent <= 0) return null;
      if (percent >= 100) return 0;
      if (samples.length < 2) return null;
      const first = samples[0];
      const last = samples[samples.length - 1];
      const span = last.at - first.at;
      const gain = last.percent - first.percent;
      if (span < ETA_MIN_SPAN_MS || gain <= 0) return null;
      const remaining = ((100 - last.percent) * span) / gain;
      return Number.isFinite(remaining) ? Math.max(0, remaining) : null;
    }

    /**
     * Read-only progress indicator for this session's background tasks, plus the
     * row bars injected into the host's own panel.
     * @param props - the slot runtime (session), the jobs observable, the roster
     *   and observation controls, and the namespace translator.
     * @returns the indicator, or nothing while no task is known.
     */
    function JobProgressBar({ sessionId, useJobs, watchRows, observe, useProjection, t }) {
      const rows = useJobs(state => state.rows[sessionId]) ?? NO_JOBS;
      const observed = useJobs(state => state.observed);

      // Figures an agent reported with the `job_progress` tool, folded on the
      // Host into the `jobProgress` projection and pushed here as one value. The
      // seat is part of the session standard kit, so its presence does not change
      // between renders; the guard only keeps a composition without it working.
      const reports = useProjection === undefined
        ? NO_REPORTS
        : (useProjection('jobProgress') ?? NO_REPORTS);

      const actions = useRef(null);
      actions.current = { watchRows, observe };

      useEffect(() => actions.current.watchRows(sessionId), [sessionId]);

      const tracked = useRef(null);
      /** id → the moment its roster row was first suspected of being stale. */
      const stale = useRef(null);
      if (stale.current === null) stale.current = new Map();
      const [staleVersion, setStaleVersion] = useState(0);
      const [finished, setFinished] = useState(null);

      /** Every live job worth painting: suspected-stale rows stay until dropped. */
      const running = useMemo(() => {
        const list = [];
        const at = Date.now();
        for (const job of rows) {
          if (!isLive(job)) continue;
          const id = String(job.id);
          const marked = stale.current.get(id);
          // Suspected but not yet dropped: keep showing it, so the pill does not
          // blink out while the roster is still catching up.
          if (marked !== undefined && at - marked >= STALE_DROP_MS) continue;
          list.push(job);
        }
        // Start order, matching the host list's own ordering: the injected row
        // bars are matched to rows by position, not by label text.
        list.sort((left, right) => left.startedAt - right.startedAt);
        return list;
      }, [rows, observed, staleVersion]);

      /**
       * Live rows in the host list's own order, including the suspected-stale
       * ones: the injected bars are matched to rows by position, so dropping an
       * entry here would shift every later bar onto a different task.
       */
      const liveOrdered = useMemo(
        () => rows.filter(isLive).sort((left, right) => left.startedAt - right.startedAt),
        [rows],
      );

      /**
       * One job's figure, in priority order: its own output, then its published
       * progress line, then a figure an agent reported with the `job_progress`
       * tool. A reported figure is the fallback on purpose — a task that prints
       * its own markers keeps the finer-grained value, and a report cannot pin a
       * task to a stale number.
       */
      const figureOf = (job) => {
        const view = observed[String(job.id)];
        const text = view === undefined ? '' : view.text;
        const parsed = lastMarker(text) ?? lastMarker(job.progress);
        if (parsed !== null) return parsed;
        const reported = reports[String(job.id)];
        return reported === undefined ? null : reported.percent;
      };

      const figures = running.map(figureOf).filter(value => value !== null);
      const aggregate = figures.length === 0
        ? null
        : Math.round(figures.reduce((sum, value) => sum + value, 0) / figures.length);

      /**
       * Remaining time, recomputed once per second and nowhere else.
       *
       * Deriving it during render made it change twice for one progress step:
       * an output frame and the clock tick each re-rendered at a slightly
       * different instant, so the figure flickered between two neighbours. The
       * render path now only reads this cached value; the report is the task
       * that finishes last, so a lagging job is never hidden.
       */
      const figuresNow = useRef([]);
      figuresNow.current = running.map(job => ({ job, percent: figureOf(job) }));
      /** Rolling `{ at, percent }` samples per task, for the windowed estimate. */
      const samples = useRef(null);
      if (samples.current === null) samples.current = new Map();
      /** The same windowed estimate, for the injected row bars (read-only). */
      const etaRef = useRef(null);
      etaRef.current = (job, percent) => etaFromSamples(samples.current.get(String(job.id)) ?? [], percent)
        ?? etaOf(job, percent, Date.now());
      const [etaMs, setEtaMs] = useState(null);
      const runningCountForEta = running.length;
      const followedKey = running.length === 0 ? '' : String(running[0].id);

      // Every live job is observed: the aggregate and the injected row bars both
      // need each task's own figure.
      const watchSignature = running.map(job => String(job.id)).join('|');
      useEffect(() => {
        if (watchSignature === '') return;
        const stops = watchSignature.split('|').map(id => actions.current.observe(sessionId, id));
        return () => { for (const stop of stops) stop() };
      }, [sessionId, watchSignature]);

      useEffect(() => {
        if (followedKey === '') return;
        tracked.current = { id: followedKey, status: 'running' };
      }, [followedKey]);

      // A live row whose stream already ended is only suspected: the roster
      // normally catches up inside the grace period, and only after the longer
      // drop window is the row taken out of the live set. `graceTimers` holds one
      // pending timer per row so every live row is covered, not just the first.
      const graceTimers = useRef(null);
      if (graceTimers.current === null) graceTimers.current = new Map();
      useEffect(() => {
        const ended = new Set();
        for (const job of liveOrdered) {
          const view = observed[String(job.id)];
          if (view !== undefined && view.streaming === false) ended.add(String(job.id));
        }
        for (const id of ended) {
          if (stale.current.has(id) || graceTimers.current.has(id)) continue;
          const timer = setTimeout(() => {
            stale.current.set(id, Date.now());
            // Suspected: recompute, which keeps the row in the live set.
            setStaleVersion(version => version + 1);
            const drop = setTimeout(() => {
              graceTimers.current.delete(id);
              // Dropped now: the next recompute leaves it out.
              setStaleVersion(version => version + 1);
            }, STALE_DROP_MS);
            graceTimers.current.set(id, drop);
          }, STALE_GRACE_MS);
          graceTimers.current.set(id, timer);
        }
        for (const [id, timer] of [...graceTimers.current]) {
          if (ended.has(id)) continue;
          clearTimeout(timer);
          graceTimers.current.delete(id);
        }
      }, [liveOrdered, observed]);

      useEffect(() => () => {
        for (const timer of graceTimers.current.values()) clearTimeout(timer);
        graceTimers.current.clear();
      }, []);

      // A task too short to be worth watching never gets an indicator: the pill
      // waits for MIN_SHOW_MS from the oldest live task's start before appearing,
      // so a quick job cannot flash a bar that is gone before it is read.
      const [revealed, setRevealed] = useState(false);
      const oldestStart = running.length === 0 ? 0 : running[0].startedAt;
      const runningForReveal = running.length;
      useEffect(() => {
        if (runningForReveal === 0) {
          setRevealed(false);
          return;
        }
        const wait = Math.max(0, MIN_SHOW_MS - (Date.now() - oldestStart));
        if (wait === 0) {
          setRevealed(true);
          return;
        }
        setRevealed(false);
        const timer = setTimeout(() => { setRevealed(true) }, wait);
        return () => { clearTimeout(timer) };
      }, [runningForReveal, oldestStart]);

      // The followed job left the live set: hold a finished card for ten seconds,
      // unless the task itself was shorter than the reveal threshold — then it
      // never showed anything and must not start showing a result card either.
      useEffect(() => {
        const following = tracked.current;
        if (following === null || following.status !== 'running') return;
        const row = rows.find(job => String(job.id) === following.id);
        if (row === undefined || isLive(row)) return;
        tracked.current = { id: following.id, status: row.status };
        const lasted = (row.finishedAt ?? Date.now()) - row.startedAt;
        if (lasted < MIN_SHOW_MS) return;
        setFinished({ status: row.status, expiresAt: Date.now() + FINISH_HOLD_MS });
      }, [rows]);

      // The card breathes once about a second before it retires, then the box
      // collapses: an expiry the eye can follow instead of a disappearing pill.
      const [closing, setClosing] = useState(false);
      useEffect(() => {
        if (finished === null) {
          setClosing(false);
          return;
        }
        const left = finished.expiresAt - Date.now();
        if (left <= 0) {
          setFinished(null);
          return;
        }
        const warn = left > FINISH_WARN_MS
          ? setTimeout(() => { setClosing(true) }, left - FINISH_WARN_MS)
          : (setClosing(true), 0);
        const timer = setTimeout(() => { setFinished(null) }, left);
        return () => {
          clearTimeout(timer);
          if (warn !== 0) clearTimeout(warn);
        };
      }, [finished]);

      // The estimate needs a clock while work is live. Each pass also records a
      // sample per task, which is what the rolling window reads.
      useEffect(() => {
        if (runningCountForEta === 0) {
          setEtaMs(null);
          samples.current.clear();
          return;
        }
        const compute = () => {
          const at = Date.now();
          const cutoff = at - ETA_WINDOW_MS;
          let worst = null;
          const live = new Set();
          for (const { job, percent } of figuresNow.current) {
            const id = String(job.id);
            live.add(id);
            let list = samples.current.get(id);
            if (list === undefined) {
              list = [];
              samples.current.set(id, list);
            }
            if (percent !== null && percent > 0) {
              list.push({ at, percent });
              while (list.length > 0 && list[0].at < cutoff) list.shift();
            }
            // Recent pace first; the whole run only when the window is too thin.
            const remaining = etaFromSamples(list, percent) ?? etaOf(job, percent, at);
            if (remaining === null) continue;
            worst = worst === null ? remaining : Math.max(worst, remaining);
          }
          for (const id of [...samples.current.keys()]) {
            if (!live.has(id)) samples.current.delete(id);
          }
          setEtaMs(current => {
            if (current === null || worst === null) return worst;
            // Keep the value while it still shows the same second, so a fraction
            // of a second never flips the label back and forth.
            return Math.round(current / 1_000) === Math.round(worst / 1_000) ? current : worst;
          });
        };
        compute();
        const timer = setInterval(compute, 1_000);
        return () => { clearInterval(timer) };
      }, [runningCountForEta]);

      // Decorate the host's own panel: one bar per live row, matched by position.
      const liveJobs = useRef([]);
      // A task the indicator has not revealed yet gets no row bars either.
      liveJobs.current = revealed ? liveOrdered : NO_JOBS;
      // The injected rows sync on their own timer, so they must read the current
      // figure function and translator rather than the ones captured at mount.
      const figureRef = useRef(null);
      figureRef.current = figureOf;
      const tRef = useRef(t);
      tRef.current = t;

      useEffect(() => {
        let frame = 0;
        let poll = 0;

        /** Let a bar fade out before it leaves the row. */
        const removeBar = (node) => {
          if (node.dataset.dshJpRemoving !== undefined) return;
          node.dataset.dshJpRemoving = '';
          node.style.transition = 'opacity 160ms ease';
          node.style.opacity = '0';
          setTimeout(() => { node.remove() }, 180);
        };

        /** One pass over every host panel: decorate the live rows, clean the rest. */
        const sync = () => {
          frame = 0;
          const jobs = liveJobs.current;
          for (const bar of document.querySelectorAll('[data-dsh-jp-row-bar]')) {
            if (!bar.isConnected || bar.parentElement === null) bar.remove();
          }
          for (const menu of hostPanelMenus()) {
            // The host list renders live rows first, in start order, so the row at
            // index i belongs to the i-th live job: no label matching at all.
            const rows = Array.from(menu.querySelectorAll(':scope > li'))
              .filter(row => row.querySelector('button') !== null);
            for (let index = 0; index < rows.length; index += 1) {
              const row = rows[index];
              // A bar already fading out must not be adopted: it leaves in 180ms.
              const existing = row.querySelector('[data-dsh-jp-row-bar]:not([data-dsh-jp-removing])');
              const job = index < jobs.length ? jobs[index] : undefined;
              if (job === undefined) {
                if (existing !== null) removeBar(existing);
                continue;
              }
              const holder = row.querySelector('button') ?? row;
              const value = figureRef.current(job);
              const bar = existing ?? rowBarNode();
              if (existing === null) {
                // Right after the row's own elapsed time; if the row shape is
                // unfamiliar, fall back to the end of the row's content.
                const after = durationNode(row);
                if (after !== null && after.parentElement !== null) {
                  after.parentElement.insertBefore(bar, after.nextSibling);
                } else {
                  holder.insertBefore(bar, holder.lastElementChild);
                }
              }
              const track = bar.firstElementChild;
              const fill = track === null ? null : track.firstElementChild;
              if (fill !== null) {
                fill.style.width = value === null ? '38%' : `${value}%`;
                fill.style.opacity = value === null ? '0.4' : '1';
              }
              const translator = tRef.current;
              const valueEl = bar.querySelector('[data-dsh-jp-row-value]');
              if (valueEl !== null) {
                valueEl.textContent = value === null
                  ? translator('running')
                  : translator('value', { percent: Math.round(value) });
              }
              const etaEl = bar.querySelector('[data-dsh-jp-row-eta]');
              if (etaEl !== null) {
                const remaining = etaRef.current(job, value);
                etaEl.textContent = remaining === null
                  ? ''
                  : translator('eta', { duration: formatDuration(remaining, translator) });
                etaEl.style.display = remaining === null ? 'none' : '';
              }
            }
          }
        };

        const schedule = () => {
          if (frame !== 0 || document.hidden) return;
          frame = requestAnimationFrame(sync);
        };

        // The panel comes and goes on its own; a cheap watcher notices it, and a
        // poll runs only while one is actually mounted. A busy task mutates the
        // row DOM many times a second, so the watcher itself is throttled.
        let lastWatch = 0;
        const watch = () => {
          const at = Date.now();
          if (at - lastWatch < 200) return;
          lastWatch = at;
          const open = hostPanelMenus().length > 0;
          if (open && poll === 0) {
            poll = setInterval(schedule, HOST_SYNC_MS);
            schedule();
            return;
          }
          if (!open && poll !== 0) {
            clearInterval(poll);
            poll = 0;
          }
        };
        const observer = new MutationObserver(watch);
        observer.observe(document.body, { childList: true, subtree: true });
        const presence = setInterval(watch, 600);
        watch();

        return () => {
          observer.disconnect();
          clearInterval(presence);
          if (poll !== 0) clearInterval(poll);
          if (frame !== 0) cancelAnimationFrame(frame);
          for (const node of document.querySelectorAll('[data-dsh-jp-row-bar]')) node.remove();
        };
      }, []);

      // What the indicator paints. Live work wins, then the finished card.
      let data = null;
      if (running.length > 0 && revealed) {
        data = { kind: 'live', percent: aggregate === null ? 0 : aggregate, indeterminate: aggregate === null };
      } else if (finished !== null && finished.expiresAt > Date.now()) {
        data = { kind: 'done', status: finished.status };
      }

      const lastPainted = useRef(null);
      /** The figure painted last, to notice a backwards move. */
      const prevPercent = useRef(null);
      if (data !== null) lastPainted.current = data;
      const view = data === null ? lastPainted.current : data;
      const phase = usePresence(data !== null);

      // The track holds a beat after the handover, then narrows away.
      const [trackClosed, setTrackClosed] = useState(false);
      const viewKind = view === null ? '' : view.kind;
      useEffect(() => {
        if (viewKind !== 'done') {
          setTrackClosed(false);
          return;
        }
        const timer = setTimeout(() => { setTrackClosed(true) }, FINISH_MORPH_MS);
        return () => { clearTimeout(timer) };
      }, [viewKind, finished]);

      if (phase === null || view === null) return null;

      const figure = view.kind === 'done'
        ? (view.status === 'completed' ? t('done') : view.status === 'failed' ? t('fail') : t('cancel'))
        : view.indeterminate ? t('running') : t('value', { percent: view.percent });

      // A figure that moved backwards gets its own cue, so a wrong parse or a
      // restarted task is visible rather than silently drawn as progress.
      const regressed = prevPercent.current !== null
        && view.kind === 'live'
        && !view.indeterminate
        && view.percent < prevPercent.current;
      if (view.kind === 'live' && !view.indeterminate) prevPercent.current = view.percent;
      if (view.kind !== 'live') prevPercent.current = null;

      // The handover from running to finished is staged instead of swapped: the
      // bar runs to full in the status colour, holds a beat, then the track
      // narrows away and only the mark is left. Because the track's own width
      // animates (a length, so it interpolates), the pill shrinks with it
      // rather than jumping to a new size.
      const isDone = view.kind === 'done';
      const trackWidth = isDone ? (trackClosed ? '0px' : '96px') : '96px';
      const markColor = view.status === 'completed'
        ? 'var(--dsw-alias-state-success-primary, #16a34a)'
        : view.status === 'failed'
          ? 'var(--dsw-alias-state-error-primary, #dc2626)'
          : FILL_BG;

      const inner = [
        h('span', {
          key: 'track',
          className: 'dsh-jp-track',
          ...(!isDone && view.indeterminate ? { 'data-unknown': '' } : {}),
          'aria-hidden': true,
          style: {
            display: 'block', flex: '0 0 auto', width: trackWidth, height: '6px',
            borderRadius: '999px', overflow: 'hidden', background: TRACK_BG,
            opacity: isDone && trackClosed ? 0 : 1,
            transition: 'width 280ms ' + EASE + ',opacity 180ms ease',
          },
        },
        h('span', {
          className: 'dsh-jp-fill',
          ...(!isDone && view.indeterminate ? { 'data-indeterminate': '' } : {}),
          ...(!isDone && !view.indeterminate ? { 'data-live': '' } : {}),
          style: {
            display: 'block', height: '100%',
            width: isDone ? '100%' : view.indeterminate ? '38%' : `${view.percent}%`,
            borderRadius: '999px',
            background: isDone ? markColor : FILL_BG,
            transition: 'width 320ms ' + EASE + ',background 220ms ease',
          },
        })),
        isDone
          ? h('span', {
            key: 'state',
            className: 'dsh-jp-state',
            ...(closing ? { 'data-closing': '' } : {}),
          }, statusMark(view.status), h('span', { className: 'dsh-jp-state-text' }, figure))
          : h('span', {
            key: 'value',
            className: 'dsh-jp-value',
            ...(regressed ? { 'data-regressed': '' } : {}),
            style: { flex: '0 0 auto', minWidth: '26px', textAlign: 'right', color: 'var(--dsw-alias-label-secondary)' },
          }, figure),
        // Remaining time, to the right of the figure: an estimate from the
        // task's own pace, so it appears only once a figure exists.
        !isDone && etaMs !== null
          ? h('span', {
            key: 'eta',
            style: {
              flex: '0 0 auto', whiteSpace: 'nowrap',
              color: 'var(--dsw-alias-label-tertiary)',
              fontVariantNumeric: 'tabular-nums',
            },
            title: t('eta', { duration: formatDuration(etaMs, t) }),
          }, t('eta', { duration: formatDuration(etaMs, t) }))
          : null,
      ];

      return h(
        React.Fragment,
        null,
        h('style', { key: 'style' }, STYLE),
        h(
          'button',
          {
            key: 'control',
            type: 'button',
            className: 'dsh-jp',
            'data-phase': phase,
            'data-clickable': '',
            'aria-label': t('label') + ' ' + figure,
            title: t('label') + ' \u00b7 ' + figure,
            // The host trigger stays the single way into the task panel: a press
            // here is forwarded to it, so clicking either side does the same.
            onClick: () => {
              const marker = document.querySelector('[data-job-count]');
              const trigger = marker === null ? null : marker.closest('button');
              if (trigger !== null) trigger.click();
            },
          },
          // The inner box leaves first on the way out, then the pill collapses.
          h('span', { className: 'dsh-jp-inner' }, inner),
        ),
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
          // Its own cell, right after the shipped job button (order 20). The host
          // trigger stays the only way into the task panel.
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