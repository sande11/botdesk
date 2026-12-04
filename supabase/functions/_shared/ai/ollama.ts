/**
 * Built-in models served by Ollama on this server: Llama for answers and an
 * embedding model for search, with no third-party API key and no per-token
 * cost. Configured once for the whole server, not per workspace:
 *
 *   OLLAMA_BASE_URL          e.g. http://ollama:11434 (see docker-compose.llm.yml)
 *   OLLAMA_CHAT_MODELS       comma-separated; the first is the default, e.g. llama3.1:8b
 *   OLLAMA_EMBEDDING_MODELS  comma-separated, 1024-dimensional; the first is the default, e.g. bge-m3
 *   OLLAMA_API_KEY           optional Bearer token, if Ollama sits behind an authenticating proxy
 *
 * When OLLAMA_BASE_URL is set, new bots and knowledge bases use these models
 * by default. Chat goes through Ollama's OpenAI-compatible API; embeddings
 * through its native /api/embed, which truncates text that is too long for
 * the model instead of failing.
 */
import { env } from '../env.ts'
import { postJson } from './fetch.ts'
import { compatibleModel } from './openai.ts'
import { type ChatModel, type EmbeddingModel, ProviderError } from './types.ts'

export interface OllamaConfig {
  baseUrl: string
  chatModels: string[]
  embeddingModels: string[]
  apiKey?: string
}

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)

/** The server's Ollama setup, or null when OLLAMA_BASE_URL is not set. */
export function ollamaConfig(): OllamaConfig | null {
  const base = env('OLLAMA_BASE_URL')
  if (!base) return null
  return {
    baseUrl: base.trim().replace(/\/+$/, '').replace(/\/v1$/, ''),
    chatModels: list(env('OLLAMA_CHAT_MODELS')),
    embeddingModels: list(env('OLLAMA_EMBEDDING_MODELS')),
    apiKey: env('OLLAMA_API_KEY'),
  }
}

// Local models can be slow, above all on a CPU and when the model is still
// loading; a timed-out generation is not worth repeating more than once.
const TIMEOUT_MS = 300_000

/** Says where Ollama was expected when it can't be reached at all. */
function explain(cfg: OllamaConfig, err: unknown): unknown {
  if (err instanceof ProviderError && err.status === 0) {
    return new ProviderError(
      'Ollama',
      0,
      `${err.message}. Is Ollama running at ${cfg.baseUrl}? Start it with "npm run llm:up".`,
      true,
    )
  }
  return err
}

export function ollamaChat(cfg: OllamaConfig, model: string): ChatModel {
  const m = compatibleModel({
    apiKey: cfg.apiKey ?? 'ollama', // Ollama ignores it; an authenticating proxy may not
    model,
    baseUrl: `${cfg.baseUrl}/v1`,
    provider: 'ollama',
    platformKey: true, // the server pays for it, like a platform key
    name: 'Ollama',
    timeoutMs: TIMEOUT_MS,
    retries: 1,
  })
  return {
    ...m,
    complete: (req) => m.complete(req).catch((err) => Promise.reject(explain(cfg, err))),
    stream: (req, onDelta) => m.stream(req, onDelta).catch((err) => Promise.reject(explain(cfg, err))),
  }
}

// Some embedding models search better when queries carry an instruction.
const QUERY_PREFIX: Record<string, string> = {
  'mxbai-embed-large': 'Represent this sentence for searching relevant passages: ',
}

export function ollamaEmbeddings(cfg: OllamaConfig, model: string): EmbeddingModel {
  const headers: Record<string, string> = cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}
  const queryPrefix = QUERY_PREFIX[model.split(':')[0]] ?? ''
  return {
    provider: 'ollama',
    model,
    platformKey: true,
    dims: 1024,
    async embed(texts, kind) {
      const vectors: number[][] = []
      let tokens = 0
      for (let i = 0; i < texts.length; i += 16) {
        const batch = texts.slice(i, i + 16).map((t) => (kind === 'query' ? queryPrefix : '') + (t.slice(0, 24_000) || ' '))
        let res: Response
        try {
          res = await postJson(
            'Ollama',
            `${cfg.baseUrl}/api/embed`,
            headers,
            { model, input: batch, truncate: true },
            { timeoutMs: TIMEOUT_MS, retries: 1 },
          )
        } catch (err) {
          throw explain(cfg, err)
        }
        const j = await res.json()
        const got: number[][] = j.embeddings ?? []
        if (got.length !== batch.length) {
          throw new ProviderError('Ollama', 502, `Ollama returned ${got.length} embeddings for ${batch.length} texts.`, true)
        }
        const wrong = got.find((v) => v.length !== 1024)
        if (wrong) {
          throw new ProviderError(
            'Ollama',
            400,
            `The Ollama model "${model}" makes ${wrong.length}-dimensional embeddings; BotDesk needs 1024. ` +
              'Use bge-m3 or mxbai-embed-large.',
          )
        }
        vectors.push(...got)
        tokens += j.prompt_eval_count ?? 0
      }
      return { vectors, tokens }
    },
  }
}
