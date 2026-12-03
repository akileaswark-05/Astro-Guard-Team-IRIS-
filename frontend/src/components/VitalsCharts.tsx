"use client";

import React, { useEffect, useRef } from "react";
import { OrganSystem, Severity, Vitals } from "@/types/telemetry";

export interface VitalsHistoryPoint extends Vitals {
  timeStr: string;
  doseRate?: number;
}

interface VitalsChartsProps {
  history: VitalsHistoryPoint[];
  currentVitals?: Vitals;
  selectedOrgan: OrganSystem;
  organStatus: Record<OrganSystem, Severity>;
  scenario?: string;
  anomalyScore?: number;
}

// 25 mm/s clinical monitor sweep speed at standard 96 DPI (25 * 96 / 25.4 ≈ 94.49 px/s)
const SWEEP_PX_PER_SEC = 94.5;
const BUFFER_SECONDS = 12;

interface PpgSample {
  t: number;
  v: number;
}

/**
 * Evaluates a physiological arterial plethysmograph (PPG) pulse waveform
 * for a normalized cardiac phase in [0, 1), modulated by clinical scenario.
 */
function evaluatePpgWave(
  phase: number,
  scenario: string,
  simTime: number,
  beatIndex: number
): number {
  let amplitude = 0.84;
  let downWidth = 0.145;
  let notchDepth = 0.095;
  let dicroticAmp = 0.29;
  let baselineDrift = 0.014 * Math.sin(simTime * 1.45);

  if (scenario === "solar_storm_tachycardia") {
    // Hyperdynamic, tighter systolic spike, blunted dicrotic notch, beat-to-beat alternans
    amplitude = 0.94 + 0.06 * Math.sin(beatIndex * 2.1);
    downWidth = 0.105;
    notchDepth = 0.045;
    dicroticAmp = 0.19;
    baselineDrift =
      0.028 * Math.sin(simTime * 3.6) + 0.012 * Math.sin(simTime * 17.5);
  } else if (scenario === "circadian_hypoglycemia") {
    // Dampened pulse amplitude, sluggish widened systolic peak, autonomic baseline wander
    amplitude = 0.56 + 0.04 * Math.sin(beatIndex * 1.3);
    downWidth = 0.175;
    notchDepth = 0.065;
    dicroticAmp = 0.24;
    baselineDrift = 0.052 * Math.sin(simTime * 0.85);
  } else if (scenario === "co2_spike") {
    // Bounding hypercapnic pulse with pronounced respiratory excursion
    amplitude = 0.91;
    downWidth = 0.135;
    notchDepth = 0.08;
    dicroticAmp = 0.27;
    baselineDrift = 0.062 * Math.sin(simTime * 2.1);
  }

  // Sharp systolic upstroke -> systolic peak at phase 0.16
  const pPeak = 0.16;
  const sysSigma = phase < pPeak ? 0.042 : downWidth;
  const systolic = Math.exp(-Math.pow((phase - pPeak) / sysSigma, 2));

  // Dicrotic notch (incisura) dip at phase 0.32
  const pNotch = 0.32;
  const notch = notchDepth * Math.exp(-Math.pow((phase - pNotch) / 0.025, 2));

  // Dicrotic wave & exponential diastolic decay tail
  const pDic = 0.39;
  const dicSigma = phase < pDic ? 0.055 : 0.175;
  const dicrotic = dicroticAmp * Math.exp(-Math.pow((phase - pDic) / dicSigma, 2));

  const raw = 0.12 + baselineDrift + amplitude * Math.max(0, systolic + dicrotic - notch);
  return Math.max(0.03, Math.min(0.98, raw));
}

export const VitalsCharts: React.FC<VitalsChartsProps> = ({
  currentVitals,
  scenario = "nominal_orbit",
}) => {
  const hr = currentVitals?.heart_rate ? Math.round(currentVitals.heart_rate) : 72;
  const sbp = currentVitals?.systolic_bp ? Math.round(currentVitals.systolic_bp) : 118;
  const dbp = currentVitals?.diastolic_bp ? Math.round(currentVitals.diastolic_bp) : 76;
  const bg = currentVitals?.blood_sugar ? Math.round(currentVitals.blood_sugar) : 94;
  const temp = currentVitals?.body_temp ? currentVitals.body_temp.toFixed(1) : "36.8";
  const sleep = currentVitals?.sleep_hours ? currentVitals.sleep_hours.toFixed(1) : "7.6";

  const isTachycardia = hr > 100;
  const isBradycardia = hr < 60;
  const traceColor = isTachycardia
    ? "#FF2A85"
    : isBradycardia
    ? "#FFB800"
    : "#00F0FF";

  // Refs for glitch-free continuous 60fps canvas animation
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const hrRef = useRef<number>(hr);
  const scenarioRef = useRef<string>(scenario);
  const colorRef = useRef<string>(traceColor);

  hrRef.current = currentVitals?.heart_rate || 72;
  scenarioRef.current = scenario;
  colorRef.current = traceColor;

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    // Seed initial 10s of PPG history so the trace is immediately populated on mount
    const sampleDt = 1 / 120; // 120 Hz internal waveform resolution
    const samples: PpgSample[] = [];
    let simTime = 0;
    let phase = 0;
    let beatCount = 0;
    let smoothedBpm = hrRef.current;

    const seedSteps = Math.floor(BUFFER_SECONDS / sampleDt);
    for (let i = 0; i < seedSteps; i++) {
      const freq = smoothedBpm / 60;
      phase += sampleDt * freq;
      if (phase >= 1) {
        phase -= Math.floor(phase);
        beatCount += 1;
      }
      samples.push({
        t: simTime,
        v: evaluatePpgWave(phase, scenarioRef.current, simTime, beatCount),
      });
      simTime += sampleDt;
    }

    let lastFrameMs = performance.now();
    let rafId = 0;

    const syncCanvasSize = () => {
      const rect = container.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.max(1, Math.floor(rect.width * dpr));
      const targetH = Math.max(1, Math.floor(rect.height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      return { cssW: rect.width, cssH: rect.height, dpr };
    };

    const renderFrame = (nowMs: number) => {
      const rawDt = (nowMs - lastFrameMs) / 1000;
      lastFrameMs = nowMs;
      const dt = Math.min(0.08, Math.max(0.001, rawDt));

      // Smooth BPM transitions so scenario jumps glide cleanly without discontinuities
      smoothedBpm += (hrRef.current - smoothedBpm) * Math.min(1, dt * 4.5);

      const sc = scenarioRef.current;
      // Modulate instantaneous beat-to-beat rhythm during anomalies
      let rhythmFactor = 1.0;
      if (sc === "solar_storm_tachycardia") {
        rhythmFactor = 1.0 + 0.06 * Math.sin(simTime * 5.2);
      } else if (sc === "circadian_hypoglycemia") {
        rhythmFactor = 1.0 + 0.09 * Math.sin(simTime * 1.1);
      } else if (sc === "co2_spike") {
        rhythmFactor = 1.0 + 0.05 * Math.sin(simTime * 2.3);
      }

      const instFreq = Math.max(0.5, (smoothedBpm / 60) * rhythmFactor);

      // Step simulation forward in fixed substeps for smooth peaks at high BPM
      const subSteps = Math.max(1, Math.ceil(dt / sampleDt));
      const subDt = dt / subSteps;
      for (let s = 0; s < subSteps; s++) {
        phase += subDt * instFreq;
        if (phase >= 1) {
          phase -= Math.floor(phase);
          beatCount += 1;
        }
        simTime += subDt;
        samples.push({
          t: simTime,
          v: evaluatePpgWave(phase, sc, simTime, beatCount),
        });
      }

      // Prune samples older than BUFFER_SECONDS
      const minKeepTime = simTime - BUFFER_SECONDS;
      while (samples.length > 2 && samples[1].t < minKeepTime) {
        samples.shift();
      }

      const { cssW, cssH, dpr } = syncCanvasSize();
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, cssW, cssH);

      const padTop = 22;
      const padBottom = 18;
      const padLeft = 30;
      const padRight = 10;
      const plotW = Math.max(10, cssW - padLeft - padRight);
      const plotH = Math.max(10, cssH - padTop - padBottom);

      // ── Clinical graticule grid (5mm minor / 25mm major at 25 mm/s) ──
      const majorStepX = SWEEP_PX_PER_SEC; // 1.0s (25mm)
      const minorStepX = SWEEP_PX_PER_SEC / 5; // 0.2s (5mm)

      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(168, 85, 247, 0.08)";
      ctx.beginPath();
      for (let gx = plotW; gx >= 0; gx -= minorStepX) {
        const x = padLeft + gx;
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, padTop + plotH);
      }
      const minorY = plotH / 4;
      for (let i = 0; i <= 4; i++) {
        const y = padTop + i * minorY;
        ctx.moveTo(padLeft, y);
        ctx.lineTo(padLeft + plotW, y);
      }
      ctx.stroke();

      ctx.strokeStyle = "rgba(168, 85, 247, 0.18)";
      ctx.beginPath();
      for (let gx = plotW; gx >= 0; gx -= majorStepX) {
        const x = padLeft + gx;
        ctx.moveTo(x, padTop);
        ctx.lineTo(x, padTop + plotH);
      }
      ctx.moveTo(padLeft, padTop + plotH * 0.5);
      ctx.lineTo(padLeft + plotW, padTop + plotH * 0.5);
      ctx.stroke();

      // ── Y-axis & X-axis clinical markers (no duplicate zeros) ──
      ctx.fillStyle = "rgba(255, 255, 255, 0.42)";
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText("1.0", padLeft - 5, padTop + 4);
      ctx.fillText("0.5", padLeft - 5, padTop + plotH * 0.5);
      ctx.fillText("0.0", padLeft - 5, padTop + plotH - 2);

      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      const totalVisibleSec = plotW / SWEEP_PX_PER_SEC;
      for (let sec = 0; sec <= Math.floor(totalVisibleSec); sec += 2) {
        const x = padLeft + plotW - sec * SWEEP_PX_PER_SEC;
        if (x > padLeft + 14) {
          ctx.fillText(sec === 0 ? "NOW" : `-${sec}s`, x, padTop + plotH + 4);
        }
      }

      // ── Clip waveform trace inside plot area ──
      ctx.save();
      ctx.beginPath();
      ctx.rect(padLeft, padTop - 2, plotW, plotH + 4);
      ctx.clip();

      const strokeCol = colorRef.current;
      const visiblePoints: { x: number; y: number }[] = [];

      for (let i = 0; i < samples.length; i++) {
        const s = samples[i];
        const ageSec = simTime - s.t;
        const x = padLeft + plotW - ageSec * SWEEP_PX_PER_SEC;
        if (x < padLeft - 4) continue;
        const y = padTop + plotH * (1 - s.v);
        visiblePoints.push({ x, y });
      }

      if (visiblePoints.length > 1) {
        // Gradient area fill beneath PPG trace
        const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
        if (strokeCol === "#FF2A85") {
          grad.addColorStop(0, "rgba(255, 42, 133, 0.30)");
          grad.addColorStop(1, "rgba(255, 42, 133, 0.0)");
        } else if (strokeCol === "#FFB800") {
          grad.addColorStop(0, "rgba(255, 184, 0, 0.28)");
          grad.addColorStop(1, "rgba(255, 184, 0, 0.0)");
        } else {
          grad.addColorStop(0, "rgba(0, 240, 255, 0.28)");
          grad.addColorStop(1, "rgba(0, 240, 255, 0.0)");
        }

        ctx.beginPath();
        ctx.moveTo(visiblePoints[0].x, padTop + plotH);
        for (let i = 0; i < visiblePoints.length; i++) {
          ctx.lineTo(visiblePoints[i].x, visiblePoints[i].y);
        }
        ctx.lineTo(
          visiblePoints[visiblePoints.length - 1].x,
          padTop + plotH
        );
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();

        // Crisp glowing waveform trace
        ctx.beginPath();
        ctx.moveTo(visiblePoints[0].x, visiblePoints[0].y);
        for (let i = 1; i < visiblePoints.length; i++) {
          ctx.lineTo(visiblePoints[i].x, visiblePoints[i].y);
        }
        ctx.strokeStyle = strokeCol;
        ctx.lineWidth = 2;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.shadowColor = strokeCol;
        ctx.shadowBlur = 7;
        ctx.stroke();

        // Leading live pulse dot at right edge
        const lastPt = visiblePoints[visiblePoints.length - 1];
        ctx.beginPath();
        ctx.arc(lastPt.x, lastPt.y, 3, 0, Math.PI * 2);
        ctx.fillStyle = "#FFFFFF";
        ctx.shadowColor = strokeCol;
        ctx.shadowBlur = 10;
        ctx.fill();
      }

      ctx.restore();
      ctx.restore();

      rafId = requestAnimationFrame(renderFrame);
    };

    rafId = requestAnimationFrame(renderFrame);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const freqHz = (hr / 60).toFixed(2);
  const ampLabel =
    scenario === "solar_storm_tachycardia"
      ? "HYPERDYNAMIC"
      : scenario === "circadian_hypoglycemia"
      ? "DAMPENED"
      : scenario === "co2_spike"
      ? "BOUNDING"
      : "NOMINAL";

  return (
    <div className="w-full h-full max-h-[24vh] px-5 py-2 select-none vc-glass-panel border-t border-cyan-400/30 flex items-center justify-between z-10 gap-4 overflow-hidden">
      {/* ── Left: Technical Clinical BPM Readout in Vice City Outlines ── */}
      <div className="flex flex-col justify-center min-w-[205px] flex-shrink-0 bg-[#130722]/85 px-3 py-2.5 rounded-[2px] border border-cyan-400/50 shadow-[0_0_15px_rgba(0,240,255,0.2)]">
        <div className="flex items-center justify-between">
          <span className="font-display-vc text-[11px] text-cyan-300 tracking-wider">
            HEART RATE
          </span>
          <span className="font-telemetry-mono text-[9px] text-pink-400">
            ECG · LEAD II
          </span>
        </div>

        <div className="flex items-baseline gap-2 my-0.5">
          <div
            className="font-telemetry-mono font-bold text-[50px] xl:text-[64px] text-white leading-none tracking-tighter"
            style={{ textShadow: "0 0 16px rgba(0,240,255,0.3)" }}
          >
            {hr}
          </div>
          <div className="font-telemetry-mono text-[13px] text-cyan-300 font-bold">
            BPM
          </div>
        </div>

        {/* Crisp Vice City status tag */}
        <div>
          {isTachycardia ? (
            <span className="inline-block px-2 py-0.5 rounded-[2px] text-[10px] font-telemetry-mono font-bold tracking-wider bg-pink-950/60 border border-pink-500 text-pink-300 shadow-[0_0_10px_rgba(255,42,133,0.35)]">
              TACHYCARDIA · CRITICAL
            </span>
          ) : isBradycardia ? (
            <span className="inline-block px-2 py-0.5 rounded-[2px] text-[10px] font-telemetry-mono font-bold tracking-wider bg-amber-950/60 border border-amber-400 text-amber-300 shadow-[0_0_10px_rgba(251,191,36,0.35)]">
              BRADYCARDIA · ALERT
            </span>
          ) : (
            <span className="inline-block px-2 py-0.5 rounded-[2px] text-[10px] font-telemetry-mono font-bold tracking-wider bg-cyan-950/60 border border-cyan-400 text-cyan-300 shadow-[0_0_10px_rgba(0,240,255,0.35)]">
              SINUS RHYTHM · NOMINAL
            </span>
          )}
        </div>
      </div>

      {/* ── Center: Real-Time Arterial Pulse (PPG) Waveform Canvas ── */}
      <div
        ref={containerRef}
        className="flex-1 h-[94%] min-w-[240px] bg-[#130724]/80 rounded-[2px] border border-purple-500/40 shadow-[0_0_15px_rgba(168,85,247,0.15)] relative overflow-hidden"
      >
        <div className="absolute top-1.5 left-2.5 right-2.5 flex items-center justify-between font-telemetry-mono text-[9px] tracking-wider z-20 pointer-events-none">
          <span className="text-pink-400">
            PLETHYSMOGRAPH WAVEFORM · SWEEP: 25 mm/s
          </span>
          <span className="text-cyan-300/85">
            FREQ: {freqHz} Hz · AMP: {ampLabel}
          </span>
        </div>

        <canvas
          ref={canvasRef}
          className="w-full h-full block"
          aria-label="Real-time arterial plethysmograph waveform"
        />
      </div>

      {/* ── Right: 4 Modular Outlined Metric Cards (Vice City Theme) ── */}
      <div className="grid grid-cols-2 gap-2 flex-shrink-0 min-w-[325px]">
        {/* Blood Pressure Card */}
        <div className="bg-[#130722]/85 px-2.5 py-2 rounded-[2px] border border-pink-500/40 hover:border-pink-500/70 transition-colors shadow-[0_0_10px_rgba(255,42,133,0.15)]">
          <div className="font-display-vc text-[10px] text-pink-400 tracking-wider">
            BLOOD PRESSURE
          </div>
          <div className="font-telemetry-mono text-[17px] text-white font-bold leading-tight mt-0.5">
            {sbp}/{dbp} <span className="text-[11px] font-normal text-pink-300">mmHg</span>
          </div>
          <div className="font-telemetry-mono text-[9px] text-neutral-300 mt-0.5">
            MEAN: {Math.round((sbp + 2 * dbp) / 3)} mmHg
          </div>
        </div>

        {/* Glucose Card */}
        <div className="bg-[#130722]/85 px-2.5 py-2 rounded-[2px] border border-cyan-400/40 hover:border-cyan-400/70 transition-colors shadow-[0_0_10px_rgba(0,240,255,0.15)]">
          <div className="font-display-vc text-[10px] text-cyan-300 tracking-wider">
            BLOOD GLUCOSE
          </div>
          <div className="font-telemetry-mono text-[17px] text-white font-bold leading-tight mt-0.5">
            {bg} <span className="text-[11px] font-normal text-cyan-300">mg/dL</span>
          </div>
          <div className="font-telemetry-mono text-[9px] text-neutral-300 mt-0.5">
            TARGET: 75-115
          </div>
        </div>

        {/* Core Temperature Card */}
        <div className="bg-[#130722]/85 px-2.5 py-2 rounded-[2px] border border-amber-400/40 hover:border-amber-400/70 transition-colors shadow-[0_0_10px_rgba(251,191,36,0.15)]">
          <div className="font-display-vc text-[10px] text-amber-300 tracking-wider">
            CORE TEMP
          </div>
          <div className="font-telemetry-mono text-[17px] text-white font-bold leading-tight mt-0.5">
            {temp} <span className="text-[11px] font-normal text-amber-300">°C</span>
          </div>
          <div className="font-telemetry-mono text-[9px] text-neutral-300 mt-0.5">
            ORBITAL THERM
          </div>
        </div>

        {/* Sleep Rest Card */}
        <div className="bg-[#130722]/85 px-2.5 py-2 rounded-[2px] border border-purple-400/40 hover:border-purple-400/70 transition-colors shadow-[0_0_10px_rgba(168,85,247,0.15)]">
          <div className="font-display-vc text-[10px] text-purple-300 tracking-wider">
            DAILY SLEEP
          </div>
          <div className="font-telemetry-mono text-[17px] text-white font-bold leading-tight mt-0.5">
            {sleep} <span className="text-[11px] font-normal text-purple-300">h</span>
          </div>
          <div className="font-telemetry-mono text-[9px] text-neutral-300 mt-0.5">
            CIRCADIAN GOAL 8.0h
          </div>
        </div>
      </div>
    </div>
  );
};
