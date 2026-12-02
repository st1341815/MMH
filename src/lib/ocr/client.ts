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
 */

export type OcrConfig = {
  /** 服务地址，例如 http://127.0.0.1:8009 ；空串表示未启用。 */
  url: string;
  /** 单张图片的识别上限。超过就放弃 OCR、走纯 VLM，不能让整条链路卡死。 */
  timeoutMs: number;
  enabled: boolean;
};

export type OcrResult = {
  text: string;
  boxes: number;
  rows: number;
  elapsedMs: number;
};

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
    const data = (await res.json().catch(() => null)) as
      | { ok?: boolean; text?: string; boxes?: number; rows?: number; elapsedMs?: number }
      | null;
    if (!data?.ok || typeof data.text !== "string" || !data.text.trim()) {
      console.warn("[ocr] 返回体为空或无文本，回落到纯 VLM 路径");
      return null;
    }
    return {
      text: data.text,
      boxes: Number(data.boxes) || 0,
      rows: Number(data.rows) || 0,
      elapsedMs: Number(data.elapsedMs) || Date.now() - startedAt,
    };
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
