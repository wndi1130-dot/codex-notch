// Liquid gauge: two counter-drifting sine waves clipped to a vessel.
//
// The level is redrawn as SVG path data and tweened by CSS `transition: d`,
// which Chromium interpolates as long as successive paths share their command
// structure. Every generated path uses a fixed sample count, so that holds.
// The drift itself is a compositor-only `translateX` on a pre-drawn triple
// wavelength, so an idle notch pays no main-thread cost for the animation.

type LiquidVessel = "circle" | "well";

interface LiquidGaugeOptions {
  vessel?: LiquidVessel;
  size?: number;
  bubbles?: boolean;
}

interface LiquidGauge {
  readonly element: SVGSVGElement;
  setLevel(level: number): void;
  setArc(progress: number | null): void;
  setActive(active: boolean): void;
  setTone(color: string, rgb: string): void;
  destroy(): void;
}

// The renderer runs as classic scripts, so the implementation lives in an IIFE
// and only `createLiquidGauge` reaches the global scope.
const createLiquidGauge = ((): ((options?: LiquidGaugeOptions) => LiquidGauge) => {
  const SVG_NS = "http://www.w3.org/2000/svg";

  // Vessel geometry inside the 64x64 view box.
  const SURFACE_TOP = 8;
  const SURFACE_BOTTOM = 56;
  const FLOOR = 62;

  const FRONT_WAVELENGTH = 32;
  const BACK_WAVELENGTH = 21;
  const FRONT_AMPLITUDE = 1.9;
  const BACK_AMPLITUDE = 1.25;
  const BACK_LEVEL_OFFSET = 0.012;
  const BACK_PHASE = 1.9;
  const SAMPLE_STEP = 2;

  // Redraw only when the level moves enough to be visible at 54 px.
  const LEVEL_EPSILON = 0.004;

  let instanceSeq = 0;

  function clamp01(value: number): number {
    if (!Number.isFinite(value)) return 0;
    if (value < 0) return 0;
    if (value > 1) return 1;
    return value;
  }

  // Flatten the crests as the surface approaches the rim or the floor, so the
  // wave never clips through the vessel edge or exposes the empty bottom.
  function edgeDamping(level: number): number {
    const edge = Math.min(level, 1 - level);
    return Math.min(1, edge * 6 + 0.15);
  }

  function surfaceY(level: number): number {
    return SURFACE_BOTTOM - (SURFACE_BOTTOM - SURFACE_TOP) * level;
  }

  function wavePath(level: number, amplitude: number, wavelength: number, phase: number, close: boolean): string {
    const y = surfaceY(level);
    const from = -wavelength;
    const to = 64 + wavelength * 2;
    const parts: string[] = [`M ${from} ${y.toFixed(2)}`];
    for (let x = from; x <= to; x += SAMPLE_STEP) {
      const offset = Math.sin((x / wavelength) * Math.PI * 2 + phase) * amplitude;
      parts.push(`L ${x.toFixed(1)} ${(y + offset).toFixed(2)}`);
    }
    if (close) parts.push(`L ${to} ${FLOOR} L ${from} ${FLOOR} Z`);
    return parts.join(" ");
  }

  function el<K extends keyof SVGElementTagNameMap>(
    name: K,
    attrs: Record<string, string>,
  ): SVGElementTagNameMap[K] {
    const node = document.createElementNS(SVG_NS, name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  }

  function vesselNode(vessel: LiquidVessel, attrs: Record<string, string>): SVGElement {
    if (vessel === "well") {
      return el("rect", { x: "9", y: "9", width: "46", height: "46", rx: "15", ...attrs });
    }
    return el("circle", { cx: "32", cy: "32", r: "23.5", ...attrs });
  }

  // Only the circular vessel carries a progress arc; the squircle uses a bar
  // elsewhere in the bar layout instead, so its perimeter is never needed.
  const ARC_RADIUS = 28;
  const ARC_LENGTH = 2 * Math.PI * ARC_RADIUS;

  function build(options: LiquidGaugeOptions = {}): LiquidGauge {
    const vessel: LiquidVessel = options.vessel ?? "circle";
    const size = options.size ?? 54;
    const uid = `lg${++instanceSeq}`;

    const svg = el("svg", {
      class: "liquid-gauge",
      "data-vessel": vessel,
      width: String(size),
      height: String(size),
      viewBox: "0 0 64 64",
      "aria-hidden": "true",
    });

    const defs = el("defs", {});

    const clip = el("clipPath", { id: `${uid}-clip` });
    clip.append(vesselNode(vessel, {}));

    const body = el("linearGradient", { id: `${uid}-body`, x1: "0", y1: "0", x2: "0", y2: "1" });
    body.append(
      el("stop", { offset: "0%", "stop-color": "var(--liquid-color)", "stop-opacity": ".95" }),
      el("stop", { offset: "55%", "stop-color": "var(--liquid-color)", "stop-opacity": ".78" }),
      el("stop", { offset: "100%", "stop-color": "var(--liquid-color)", "stop-opacity": ".55" }),
    );

    const glass = el("radialGradient", { id: `${uid}-glass`, cx: "34%", cy: "24%", r: "72%" });
    glass.append(
      el("stop", { offset: "0%", "stop-color": "#fff", "stop-opacity": ".16" }),
      el("stop", { offset: "45%", "stop-color": "#fff", "stop-opacity": ".03" }),
      el("stop", { offset: "100%", "stop-color": "#000", "stop-opacity": ".22" }),
    );

    const rim = el("linearGradient", { id: `${uid}-rim`, x1: "0", y1: "0", x2: "0", y2: "1" });
    rim.append(
      el("stop", { offset: "0%", "stop-color": "#fff", "stop-opacity": ".30" }),
      el("stop", { offset: "60%", "stop-color": "#fff", "stop-opacity": ".04" }),
    );

    defs.append(clip, body, glass, rim);
    svg.append(defs);

    let arcTrack: SVGCircleElement | null = null;
    let arc: SVGCircleElement | null = null;
    if (vessel === "circle") {
      arcTrack = el("circle", {
        class: "liquid-arc-track",
        cx: "32",
        cy: "32",
        r: String(ARC_RADIUS),
        fill: "none",
        stroke: "var(--liquid-color)",
        "stroke-opacity": ".12",
        "stroke-width": "3.2",
      });
      arc = el("circle", {
        class: "liquid-arc",
        cx: "32",
        cy: "32",
        r: String(ARC_RADIUS),
        fill: "none",
        stroke: "var(--liquid-color)",
        "stroke-width": "3.2",
        "stroke-linecap": "round",
        transform: "rotate(-90 32 32)",
        "stroke-dasharray": `${ARC_LENGTH} ${ARC_LENGTH}`,
        "stroke-dashoffset": String(ARC_LENGTH),
      });
      svg.append(arcTrack, arc);
    }

    svg.append(vesselNode(vessel, { class: "liquid-well", fill: "#050506" }));

    const clipped = el("g", { "clip-path": `url(#${uid}-clip)` });

    const bob = el("g", { class: "liquid-bob" });
    const tilt = el("g", { class: "liquid-tilt" });

    const backDrift = el("g", { class: "liquid-drift-back" });
    const back = el("path", {
      class: "liquid-wave liquid-wave-back",
      fill: "var(--liquid-color)",
      "fill-opacity": ".38",
    });
    backDrift.append(back);

    const frontDrift = el("g", { class: "liquid-drift-front" });
    const front = el("path", {
      id: `${uid}-front`,
      class: "liquid-wave liquid-wave-front",
      fill: `url(#${uid}-body)`,
    });
    frontDrift.append(front);

    const crestDrift = el("g", { class: "liquid-drift-front" });
    const crest = el("path", {
      class: "liquid-wave liquid-crest",
      fill: "none",
      stroke: "#fff",
      "stroke-opacity": ".55",
      "stroke-width": ".9",
      "stroke-linecap": "round",
    });
    crestDrift.append(crest);

    tilt.append(backDrift, frontDrift, crestDrift);
    bob.append(tilt);
    clipped.append(bob);

    // Bubbles are clipped to the body of the liquid. Without this they keep their
    // fixed positions and float in the empty air above a low waterline.
    const bubbleClip = el("clipPath", { id: `${uid}-bubble-clip` });
    const bubbleClipShape = el("use", {});
    bubbleClipShape.setAttribute("href", `#${uid}-front`);
    bubbleClip.append(bubbleClipShape);
    defs.append(bubbleClip);

    const bubbles = el("g", { class: "liquid-bubbles", "clip-path": `url(#${uid}-bubble-clip)` });
    if (options.bubbles !== false) {
      for (let i = 0; i < 4; i += 1) {
        const bubble = el("circle", {
          class: "liquid-bubble",
          cx: String(22 + i * 6 + (i % 2 ? 2 : -2)),
          cy: String(50 - i * 3),
          r: String(0.7 + (i % 3) * 0.35),
          fill: "#fff",
          "fill-opacity": ".5",
        });
        bubble.style.animationDelay = `${(i * 0.85).toFixed(2)}s`;
        bubbles.append(bubble);
      }
    }
    clipped.append(bubbles);

    clipped.append(vesselNode(vessel, { class: "liquid-glass", fill: `url(#${uid}-glass)` }));
    clipped.append(
      el("path", {
        class: "liquid-rim",
        d: vessel === "well" ? "M12 30 A 14 14 0 0 1 26 12" : "M14 26 A 20 20 0 0 1 30 11",
        fill: "none",
        stroke: `url(#${uid}-rim)`,
        "stroke-width": "2.4",
        "stroke-linecap": "round",
      }),
    );

    svg.append(clipped);
    svg.append(
      vesselNode(vessel, {
        class: "liquid-edge",
        fill: "none",
        stroke: "#fff",
        "stroke-opacity": ".10",
        "stroke-width": "1",
      }),
    );

    let level = -1;
    let arcProgress: number | null = null;
    let active: boolean | null = null;
    let tone = "";

    function paint(next: number): void {
      const damping = edgeDamping(next);
      front.setAttribute("d", wavePath(next, FRONT_AMPLITUDE * damping, FRONT_WAVELENGTH, 0, true));
      back.setAttribute(
        "d",
        wavePath(next + BACK_LEVEL_OFFSET, BACK_AMPLITUDE * damping, BACK_WAVELENGTH, BACK_PHASE, true),
      );
      crest.setAttribute("d", wavePath(next, FRONT_AMPLITUDE * damping, FRONT_WAVELENGTH, 0, false));
      svg.dataset.empty = next <= 0.005 ? "true" : "false";
    }

    paint(0);
    level = 0;

    return {
      element: svg,

      setLevel(next: number): void {
        const value = clamp01(next);
        if (Math.abs(value - level) < LEVEL_EPSILON) return;
        level = value;
        paint(value);
      },

      setArc(progress: number | null): void {
        if (!arc || !arcTrack) return;
        if (progress === arcProgress) return;
        arcProgress = progress;
        const hidden = progress === null;
        arc.setAttribute("visibility", hidden ? "hidden" : "visible");
        arcTrack.setAttribute("visibility", hidden ? "hidden" : "visible");
        if (hidden) return;
        arc.setAttribute("stroke-dashoffset", String(ARC_LENGTH * (1 - clamp01(progress))));
      },

      setActive(next: boolean): void {
        if (next === active) return;
        active = next;
        svg.classList.toggle("is-calm", !next);
      },

      setTone(color: string, rgb: string): void {
        const key = `${color}|${rgb}`;
        if (key === tone) return;
        tone = key;
        svg.style.setProperty("--liquid-color", color);
        svg.style.setProperty("--liquid-rgb", rgb);
      },

      destroy(): void {
        svg.remove();
      },
    };
  }

  return build;
})();
