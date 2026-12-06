// Same-account model fallback only when the provider identifies a model-specific 429.
export const DEFAULT_MODEL = 'openai/gpt-oss-120b';
const DEFAULT_FALLBACK = 'openai/gpt-oss-20b';

export function draftingModels(primary: string) {
  const fallback = (process.env.GROQ_FALLBACK_MODEL ?? DEFAULT_FALLBACK).trim();
  return fallback && fallback.toLowerCase() !== 'off' && fallback !== primary ? [primary, fallback] : [primary];
}

export class GroqCooldowns {
  private until = new Map<string, number>();
  private sharedUntil = 0;

  constructor(private now = () => performance.now()) {}

  available(model: string) {
    return this.now() >= Math.max(this.sharedUntil, this.until.get(model) ?? 0);
  }

  async throttle(response: Response, model: string) {
    const header = response.headers.get('retry-after');
    const seconds = header?.trim() ? Number(header) : NaN;
    const until = this.now() + (Number.isFinite(seconds) && seconds >= 0 ? Math.max(seconds, 1) : 60) * 1000;
    const error = (await response.json().catch(() => null))?.error;
    const message = error?.message;
    const code = error?.code ?? '';
    const escaped = model.replace(/[.*+?^\$\{\}()|[\]\\]/g, '\\$&');
    const scoped = typeof message === 'string' && typeof code === 'string'
      && !/organization[_ -]wide|all models|org(?:anization)?_rate_limit/i.test(message + ' ' + code)
      && new RegExp('\\bfor model\\s+[\\x60\'"]?' + escaped + '(?![\\w./-])', 'i').test(message);
    if (scoped) this.until.set(model, Math.max(until, this.until.get(model) ?? 0));
    else this.sharedUntil = Math.max(until, this.sharedUntil);
    return scoped;
  }
}
