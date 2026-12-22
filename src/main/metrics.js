'use strict';
// tok/sec + context-fill tracking for the active stream.
// - tok/sec prefers server-reported completion tokens over decode time;
//   falls back to elapsed time since the first non-empty content delta and a
//   ~4-chars/token estimate, updating smoothly during streaming.
// - Context fill prefers server usage (prompt+completion tokens); otherwise
//   estimates ~4 chars/token for text plus a fixed per-image allowance.
const CHARS_PER_TOKEN = 4;
const IMAGE_TOKEN_ALLOWANCE = 1000; // conservative fixed allowance per image

class StreamMetrics {
  constructor({ contextLimit, promptChars, imageCount }) {
    this.contextLimit = contextLimit;
    this.promptChars = promptChars;
    this.imageCount = imageCount;
    this.firstTokenAt = null;
    this.outputChars = 0;
    this.reasoningChars = 0;
    this.usage = null;
  }

  onDelta(piece) {
    if (this.firstTokenAt === null && piece && piece.trim() !== '') {
      this.firstTokenAt = Date.now();
    }
    this.outputChars += piece.length;
  }

  // Hidden reasoning/thinking tokens: consumed against the generation budget
  // and included in usage.completion_tokens, but never displayed. Counted for
  // the decode timer and the fallback token estimate so tok/sec isn't inflated
  // by a late-starting visible timer over reasoning-inflated token counts.
  onReasoningDelta(piece) {
    if (this.firstTokenAt === null && piece && piece.trim() !== '') {
      this.firstTokenAt = Date.now();
    }
    this.reasoningChars += piece.length;
  }

  // Estimated completion tokens (visible + reasoning), used only while no
  // server usage has arrived yet.
  estTokens() {
    return Math.max(1, Math.round((this.outputChars + this.reasoningChars) / CHARS_PER_TOKEN));
  }

  setUsage(usage) {
    this.usage = usage && typeof usage === 'object' ? usage : null;
  }

  tokPerSec() {
    if (!this.firstTokenAt) return null;
    const decodeSec = (Date.now() - this.firstTokenAt) / 1000;
    if (decodeSec <= 0.05) return null;
    const reported = this.usage && Number.isFinite(this.usage.completion_tokens) ? this.usage.completion_tokens : null;
    const tokens = reported !== null ? reported : this.estTokens();
    return tokens / decodeSec;
  }

  completionTokens() {
    if (this.usage && Number.isFinite(this.usage.completion_tokens)) return this.usage.completion_tokens;
    if (this.firstTokenAt !== null || this.outputChars > 0 || this.reasoningChars > 0) return this.estTokens();
    return null;
  }

  contextUsed() {
    const outEst = Math.round(this.outputChars / CHARS_PER_TOKEN);
    if (this.usage && Number.isFinite(this.usage.prompt_tokens)) {
      const completion = Number.isFinite(this.usage.completion_tokens) ? this.usage.completion_tokens : outEst;
      return this.usage.prompt_tokens + completion;
    }
    return Math.round(this.promptChars / CHARS_PER_TOKEN)
      + this.imageCount * IMAGE_TOKEN_ALLOWANCE
      + outEst
      + Math.round(this.reasoningChars / CHARS_PER_TOKEN);
  }

  snapshot() {
    const used = this.contextUsed();
    const limit = Number.isFinite(this.contextLimit) && this.contextLimit > 0 ? this.contextLimit : 65536;
    return {
      tokPerSec: this.tokPerSec(),
      completionTokens: this.completionTokens(),
      contextUsed: used,
      contextLimit: limit,
      fillPct: Math.min(100, (used / limit) * 100)
    };
  }
}

function estimatePromptChars(messages) {
  let n = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') {
      n += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && part.type === 'text' && typeof part.text === 'string') n += part.text.length;
      }
    }
  }
  return n;
}

module.exports = { StreamMetrics, estimatePromptChars, CHARS_PER_TOKEN, IMAGE_TOKEN_ALLOWANCE };