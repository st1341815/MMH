/**
 * 本地 OCR 客户端 —— 把截图先过一遍纯本地 OCR，再把文本交给大模型「补充识别」。
 *
 * 为什么是 HTTP 而不是直接调库：
 *   PaddleOCR 运行时约 2.9 GB（venv + 模型），装进 MMH 镜像会让 Docker 层数和体积
 *   双双超限，构建直接失败。所以 OCR 以独立服务存在，MMH 只做调用方。
 *
 * 为什么是「可选能力」而不是硬依赖：
 *   MMH 有 Windows/macOS 桌面版（electron）和 Android 端，它们没有 Docker、没有
 *   Python 运行时。没配 MMH_OCR_SERVICE_URL 时必须能无声回落到纯 VLM 路径，
 *   否则桌面版直接崩。
 *
 * 分工（来自 ocrkit 的实测结论）：
 *   逐字符抄写这件事传统 OCR 优于小模型——它不会「凭常识补全」；
 *   理解版面关系这件事 OCR 完全无能。所以 OCR 只提供文字基准，
 *   冲突时以大模型目视读到的关系为准、以 OCR 读到的字为准。
 *
 * [FORK] 行级坐标：
 *   原来只回字符串，闸门拿不到「这条金额出现在哪一行」，就没法做锚定。
 *   server 侧已经把 rows 展平成 lines（含 x/y/w/h/conf），这里透传，
 *   供 facts.ts 锚定、recheck.ts 做局部重读。
 */

export type OcrConfig = {
  /** 服务地址，例如 http://127.0.0.1:8009 ；空串表示未启用。 */
  url: string;
  /** 单张图片的识别上限。超过就放弃 OCR、走纯 VLM，不能让整条链路卡死。 */
  timeoutMs: number;
  enabled: boolean;
};

/** OCR 的一行（一块检测框内的文本），坐标是原图像素坐标。 */
export type OcrLine = {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 识别置信度 0~1 */
  conf: number;
  /** 行号，便于调试时对齐提示词里的顺序 */
  row: number;
};

export type OcrResult = {
  text: string;
  boxes: number;
  rows: number;
  elapsedMs: number;
  /** 行级明细。老版本服务不返回时为空数组，调用方必须能容忍。 */
  lines: OcrLine[];
  /** text=整图识别 / region=局部重读 */
  mode: "text" | "region";
  /** 检测长边上限，排查"小字被缩放糊掉"时有用 */
  detLimitSideLen?: number;
};

/** 局部重读的区域矩形（原图像素坐标） */
export type OcrRegionBox = { x: number; y: number; w: number; h: number };

const DEFAULT_TIMEOUT_MS = 30_000;

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function getOcrConfig(): OcrConfig {
  const url = (process.env.MMH_OCR_SERVICE_URL ?? "").trim().replace(/\/+$/, "");
  return {
    url,
    timeoutMs: positiveInt(process.env.MMH_OCR_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    enabled: url.length > 0,
  };
}

/** 只接受 image/* 的 data URL；其它形态（http 链接、空值）一律跳过。 */
function splitDataUrl(dataUrl: string): { mime: string; base64: string } | null {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(dataUrl.trim());
  if (!m) return null;
  return { mime: m[1], base64: m[2] };
}

type RawOcrPayload = {
  ok?: boolean;
  text?: string;
  boxes?: number;
  rows?: number;
  elapsedMs?: number;
  mode?: string;
  detLimitSideLen?: number;
  lines?: Array<Partial<OcrLine>>;
};

/** 把服务返回体收敛成 OcrResult；字段缺失/类型不对就补默认值，不抛错。 */
function parseOcrPayload(data: RawOcrPayload | null, startedAt: number): OcrResult | null {
  if (!data?.ok || typeof data.text !== "string" || !data.text.trim()) return null;
  const lines: OcrLine[] = Array.isArray(data.lines)
    ? data.lines
        .filter((l): l is Partial<OcrLine> => Boolean(l) && typeof l.text === "string")
        .map((l, idx) => ({
          text: String(l.text ?? ""),
          x: Number(l.x) || 0,
          y: Number(l.y) || 0,
          w: Number(l.w) || 0,
          h: Number(l.h) || 0,
          conf: Number.isFinite(Number(l.conf)) ? Number(l.conf) : 1,
          row: Number.isFinite(Number(l.row)) ? Number(l.row) : idx,
        }))
        .filter((l) => l.text.trim().length > 0)
    : [];
  return {
    text: data.text,
    boxes: Number(data.boxes) || 0,
    rows: Number(data.rows) || 0,
    elapsedMs: Number(data.elapsedMs) || Date.now() - startedAt,
    lines,
    mode: data.mode === "region" ? "region" : "text",
    detLimitSideLen: Number.isFinite(Number(data.detLimitSideLen)) ? Number(data.detLimitSideLen) : undefined,
  };
}

/**
 * 识别一张截图里的文字。
 *
 * 约定：任何失败（未启用 / 超时 / 服务 5xx / 返回体不合法）都返回 null，
 * 由调用方回落到纯 VLM 路径。OCR 是增强项，不是链路的单点故障。
 */
export async function ocrImageDataUrl(
  dataUrl: string,
  options: { signal?: AbortSignal } = {},
): Promise<OcrResult | null> {
  const cfg = getOcrConfig();
  if (!cfg.enabled) return null;

  const parts = splitDataUrl(dataUrl);
  if (!parts) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  const forwardAbort = () => controller.abort();
  options.signal?.addEventListener("abort", forwardAbort);

  const startedAt = Date.now();
  try {
    const res = await fetch(`${cfg.url}/ocr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ image: dataUrl, mode: "text" }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.warn(`[ocr] 服务返回 ${res.status}，回落到纯 VLM 路径`);
      return null;
    }
    const data = (await res.json().catch(() => null)) as RawOcrPayload | null;
    const parsed = parseOcrPayload(data, startedAt);
    if (!parsed) {
      console.warn("[ocr] 返回体为空或无文本，回落到纯 VLM 路径");
      return null;
    }
    return parsed;
  } catch (error) {
    const reason = controller.signal.aborted ? `超时 ${cfg.timeoutMs}ms` : "调用失败";
    console.warn(`[ocr] ${reason}：${error instanceof Error ? error.message : String(error)}`);
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", forwardAbort);
  }
}

/**
 * 局部重读：把某一行（或某一块）裁出来放大后再识别一次。
 *
 * 为什么要放大：整图 OCR 受检测长边 1280 的限制，表体里 10px 高的数字被缩到
 * 6~7px，`0`/`O`、`8`/`B` 这类就糊了。裁出来后小图不触发缩放，等于给这一行
 * 单独开了高分辨率通道——实测 `归档到` 这种整图没认对的行，局部重读 0.7s 就准了。
 *
 * 失败一律返回 null，调用方按「重读失败」处理，不能让主链路卡住。
 */
export async function ocrRegionDataUrl(
  dataUrl: string,
  box: OcrRegionBox,
  options: { pad?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<OcrResult | null> {
  const cfg = getOcrConfig();
  if (!cfg.enabled) return null;
  if (!splitDataUrl(dataUrl)) return null;
  if (!Number.isFinite(box.w) || !Number.isFinite(box.h) || box.w <= 0 || box.h <= 0) return null;

  const timeoutMs = options.timeoutMs ?? cfg.timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const forwardAbort = () => controller.abort();
  options.signal?.addEventListener("abort", forwardAbort);

  const startedAt = Date.now();
  try {
    const res = await fetch(`${cfg.url}/ocr/region`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        image: dataUrl,
        box: { x: box.x, y: box.y, w: box.w, h: box.h },
        pad: options.pad ?? 0.5,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.warn(`[ocr] 局部重读返回 ${res.status}`);
      return null;
    }
    const data = (await res.json().catch(() => null)) as RawOcrPayload | null;
    const parsed = parseOcrPayload(data, startedAt);
    if (!parsed) {
      console.warn("[ocr] 局部重读无文本");
      return null;
    }
    return parsed;
  } catch (error) {
    const reason = controller.signal.aborted ? `超时 ${timeoutMs}ms` : "调用失败";
    console.warn(`[ocr] 局部重读${reason}：${error instanceof Error ? error.message : String(error)}`);
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", forwardAbort);
  }
}

/**
 * 把 OCR 结果拼成注入提示词的片段。
 *
 * 措辞是刻意的：先声明「这是逐字符机器识别的结果、不会编造」，
 * 再要求「冲突时以它为准」。否则大模型会用自己的目视猜测覆盖掉准确的字，
 * 而幻觉出来的金额比认不出更危险。
 */
export function buildOcrPromptBlock(result: OcrResult): string {
  return [
    "【本地 OCR 逐字符识别结果】（按行输出，`|` 分隔同一行的不同列，y= 为该行纵坐标）",
    "说明：以上文字由本地 OCR 引擎逐字符识别，不依赖常识补全，数字与编号请以此为准；",
    "若你的目视读取与之冲突，以 OCR 文本为准。你负责补充版面关系（哪一列是金额、哪一行是表头）。",
    "----- OCR BEGIN -----",
    result.text.trim(),
    "----- OCR END -----",
  ].join("\n");
}
