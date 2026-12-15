/**
 * UniOrg — graph-renderer.js
 * ==========================
 * Pure rendering layer for the task graph. No DOM queries (canvas + svg are
 * passed in), no Supabase, no event bus. Exposes:
 *   UniOrg.graphRenderer = { layout, draw, drawPulses }
 *
 * Depends on D3 v7 (window.d3) being loaded before this file.
 *
 * Field reality (verified): deadline (date), course_code, priority high|med|low,
 * status done/cancelled = complete. Momentum is read via UniOrg.momentum.get()
 * by graph.js and stored on each node as node._momentum before drawing — the
 * renderer never calls momentum itself (keeps it pure).
 *
 * Node shape used by the renderer:
 *   { id, type:'task'|'course', x, y, fx, fy, task?, code?,
 *     _hover?, _hidden?, _momentum?, _daysToDue? }
 */

(function () {
  'use strict';

  if (typeof UniOrg === 'undefined') {
    console.error('[UniOrg] profile.js must be loaded before graph-renderer.js');
    return;
  }

  // ── Palette (matches the design system tokens) ─────────────────────────────
  const C = {
    rust:  '#B5683E',
    amber: '#C99B3F',
    sage:  '#7E8A5E',
    accent:'#C8A24C',
    text:  '#EDEBE3',
  };

  // ── Geometry helpers ───────────────────────────────────────────────────────

  function _radius(task) {
    switch (task && task.priority) {
      case 'high':   return 12;   // top tier (schema max)
      case 'medium': return 8.5;
      case 'low':    return 7;
      default:       return 8.5;
    }
  }

  function _daysUntil(dateStr) {
    if (!dateStr) return Infinity;
    const due = new Date(dateStr + (dateStr.length === 10 ? 'T23:59:59' : '')).getTime();
    if (isNaN(due)) return Infinity;
    return (due - Date.now()) / 86_400_000;
  }

  function _nodeColor(node) {
    const days = node._daysToDue != null ? node._daysToDue : _daysUntil(node.task && node.task.deadline);
    const m    = node._momentum;
    if (days <= 3 || m === 'critical') return C.rust;
    if (days <= 7 || m === 'stalled')  return C.amber;
    return C.sage;
  }

  // ── Layout (headless force simulation, settled then pinned) ─────────────────

  /**
   * Run a headless D3 force layout and pin every node.
   * @param {Array} nodes  task + course nodes (course nodes should already have fx/fy)
   * @param {Array} links  { source, target, kind:'course'|'deadline' }
   * @param {number} W
   * @param {number} H
   * @returns {Array} the same nodes, now positioned and pinned
   */
  function layout(nodes, links, W, H) {
    if (!window.d3) {
      console.error('[UniOrg.graphRenderer] D3 not loaded');
      return nodes;
    }

    const sim = window.d3.forceSimulation(nodes)
      .force('link', window.d3.forceLink(links)
        .id(function (d) { return d.id; })
        .distance(function (l) { return l.kind === 'course' ? 64 : 46; })
        .strength(function (l) { return l.kind === 'course' ? 0.55 : 0.08; })
      )
      .force('charge', window.d3.forceManyBody().strength(-150))
      .force('center', window.d3.forceCenter(W / 2, H / 2).strength(0.04))
      .force('collide', window.d3.forceCollide(24))
      .alphaDecay(0.06)
      .stop();

    for (let i = 0; i < 280; i++) sim.tick();

    nodes.forEach(function (n) {
      if (n.type === 'task') { n.fx = n.x; n.fy = n.y; }
    });

    return nodes;
  }

  // ── Draw (single pass, no animation loop) ───────────────────────────────────

  /**
   * @param {CanvasRenderingContext2D} ctx
   * @param {Array} nodes
   * @param {Array} links
   * @param {Array} tasks   (kept for parity; node.task is the source of truth)
   * @param {string|null} hoverId
   * @param {number} dpr
   * @param {Date|null} scrubberDate  optional — hides tasks due before this date
   */
  function draw(ctx, nodes, links, tasks, hoverId, dpr, scrubberDate) {
    const cv = ctx.canvas;
    const W  = cv.width  / dpr;
    const H  = cv.height / dpr;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    // Semester-arc scrubber: mark hidden nodes
    nodes.forEach(function (n) {
      n._hidden = false;
      if (scrubberDate && n.type === 'task' && n.task && n.task.deadline) {
        const due = new Date(n.task.deadline + 'T23:59:59');
        if (!isNaN(due) && due < scrubberDate) n._hidden = true;
      }
    });

    const byId = {};
    nodes.forEach(function (n) { byId[n.id] = n; });

    // Determine hover neighbourhood
    const hoverNode = hoverId ? byId[hoverId] : null;
    const neighbours = {};
    if (hoverNode) {
      neighbours[hoverNode.id] = true;
      links.forEach(function (l) {
        const s = typeof l.source === 'object' ? l.source.id : l.source;
        const t = typeof l.target === 'object' ? l.target.id : l.target;
        if (s === hoverNode.id) neighbours[t] = true;
        if (t === hoverNode.id) neighbours[s] = true;
      });
    }

    // ── Heat layer (urgent task pools) ──
    nodes.forEach(function (n) {
      if (n.type !== 'task' || n._hidden) return;
      const days = n._daysToDue != null ? n._daysToDue : _daysUntil(n.task && n.task.deadline);
      if (days > 7) return;
      const intensity = Math.max(0, 1 - days / 7);
      const g = ctx.createRadialGradient(n.x, n.y, 0, n.x, n.y, 62);
      g.addColorStop(0, 'rgba(181,104,62,' + (0.10 * intensity) + ')');
      g.addColorStop(1, 'rgba(181,104,62,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(n.x, n.y, 62, 0, Math.PI * 2); ctx.fill();
    });

    // ── Edges ──
    links.forEach(function (l) {
      const s = typeof l.source === 'object' ? l.source : byId[l.source];
      const t = typeof l.target === 'object' ? l.target : byId[l.target];
      if (!s || !t) return;
      if (s._hidden || t._hidden) return;

      const involved = hoverNode && (neighbours[s.id] && neighbours[t.id] &&
                       (s.id === hoverNode.id || t.id === hoverNode.id));

      if (l.kind === 'deadline') {
        ctx.setLineDash([2.5, 4]);
        ctx.strokeStyle = involved ? 'rgba(201,155,63,0.6)' : 'rgba(201,155,63,0.22)';
        ctx.lineWidth = 0.8;
      } else {
        ctx.setLineDash([]);
        ctx.strokeStyle = involved ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.06)';
        ctx.lineWidth = 0.7;
      }
      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(t.x, t.y);
      ctx.stroke();
    });
    ctx.setLineDash([]);

    // ── Course anchor labels (text only) ──
    nodes.forEach(function (n) {
      if (n.type !== 'course') return;
      ctx.globalAlpha = 1;
      ctx.fillStyle = 'rgba(237,235,227,0.22)';
      ctx.font = '10.5px "Geist Mono", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(n.code || '', n.x, n.y);
    });

    // ── Task nodes ──
    nodes.forEach(function (n) {
      if (n.type !== 'task' || n._hidden) return;

      // hover dimming
      if (hoverNode && !neighbours[n.id]) ctx.globalAlpha = 0.18;
      else ctx.globalAlpha = 1;

      const r    = _radius(n.task);
      const fill = _nodeColor(n);

      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();

      // momentum border
      if (n._momentum === 'active') {
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = 'rgba(126,138,94,0.95)';
        ctx.stroke();
      } else if (n._momentum === 'critical') {
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(181,104,62,1)';
        ctx.stroke();
      }

      // hover ring
      if (hoverId === n.id) {
        ctx.beginPath();
        ctx.arc(n.x, n.y, r + 3, 0, Math.PI * 2);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(237,235,227,0.85)';
        ctx.stroke();
      }
    });

    ctx.globalAlpha = 1;
  }

  // ── Pulses (watched tasks) — SVG layer, CSS-animated ────────────────────────

  /**
   * @param {SVGElement} svgEl
   * @param {Array} nodes
   * @param {Function} isWatched  (taskId) => boolean
   */
  function drawPulses(svgEl, nodes, isWatched) {
    if (!svgEl) return;
    let html = '';
    nodes.forEach(function (n) {
      if (n.type !== 'task' || n._hidden) return;
      const taskId = n.task && n.task.id;
      if (!taskId || !isWatched(taskId)) return;
      html += '<circle class="graph-pr" cx="' + n.x + '" cy="' + n.y + '" r="11" ' +
              'fill="none" stroke="' + C.accent + '" stroke-width="1"></circle>';
    });
    svgEl.innerHTML = html;
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  UniOrg.graphRenderer = {
    layout:     layout,
    draw:       draw,
    drawPulses: drawPulses,
    // exposed for graph.js hit-testing / colour parity
    radius:     _radius,
    nodeColor:  _nodeColor,
    daysUntil:  _daysUntil,
  };

  UniOrg.events.emit('graphRenderer:ready', {});

})();
