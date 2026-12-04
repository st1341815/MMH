/**
 * [FORK] 证据闸门的开关与阈值。
 *
 * 为什么要一个"模式"而不是直接拦截：OCR 自己也会认错字（实测手机截屏
 * `CDG4GY37`→`G4G37`、`/vol1/1000/Docker`→`/vol1/1000/Dov`），初期把
 * 误报当错误拦下来，用户会觉得"AI 变笨了"。所以先 warn：照常算、照常标红、
 * 照常写审计，但不阻断。跑一段时间拿到真实误报率，再切 enforce。
 *
 *   off      闸门不执行，行为与改造前逐字一致（逃生阀）
 *   warn     执行并标红，不拦截（默认）
 *   enforce  硬拒绝的条目从 items 里剔除，由前端提示重新录入
 */
export type GateMode = "off" | "warn" | "enforce";

export type GateConfig = {
  mode: GateMode;
  /** 数字串允许的编辑距离：1 用来吸收 O↔0 / l↔1 这类形近字 */
  maxAmountEditDistance: number;
  /** rawText 锚定的最短子串长度；太短会满屏误命中 */
  minAnchorChars: number;
  /** rawText 整段找不到时，退回到逐行相似度比对的下限 */
  minLineSimilarity: number;
  /** 单次请求最多重读几条可疑行（局部重读是额外推理，要封顶） */
  maxRechecks: number;
  /** 单条重读的超时；超时就当重读失败，不阻断主链路 */
  recheckTimeoutMs: number;
  /** 行级置信度低于此值就标 low_confidence */
  minLineConfidence: number;
  /** 覆盖检查：候选行数超出提取条数多少才告警（1 = 少一条就报） */
  coverageSlack: number;
};

function intFromEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function getGateConfig(): GateConfig {
  const rawMode = (process.env.MMH_OCR_GATE ?? "warn").trim().toLowerCase();
  const mode: GateMode = rawMode === "off" || rawMode === "enforce" ? rawMode : "warn";
  return {
    mode,
    maxAmountEditDistance: intFromEnv(process.env.MMH_OCR_GATE_MAX_EDIT, 1, 0, 2),
    minAnchorChars: intFromEnv(process.env.MMH_OCR_GATE_MIN_ANCHOR, 4, 3, 20),
    minLineSimilarity: 0.72,
    maxRechecks: intFromEnv(process.env.MMH_OCR_GATE_MAX_RECHECK, 2, 0, 5),
    recheckTimeoutMs: intFromEnv(process.env.MMH_OCR_GATE_RECHECK_TIMEOUT_MS, 15000, 1000, 60000),
    minLineConfidence: 0.6,
    coverageSlack: 0,
  };
}

/** 闸门是否真的需要跑（off 时连 OCR 行级数据都不用要） */
export function gateEnabled(cfg: GateConfig): boolean {
  return cfg.mode !== "off";
}
