import crypto from 'node:crypto';
import { GoogleGenAI } from '@google/genai';

export const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
export const REQUEST_TIMEOUT_MS = 35_000;
const MAX_RETRIES = 2;
const BASE_RETRY_DELAY_MS = 800;

const VALID_MODEL_ID_PATTERN = /^(?:models\/)?gemini-[a-z0-9][a-z0-9._-]{1,62}$/;
const SECRET_LIKE_PATTERN = /(?:^AQ\.|^AIza|^ya29\.|^sk-|^ghp_|^xox[baprs]-)/;

export interface ModelConfigValidation {
  model: string;
  source: 'default' | 'env' | 'fallback';
  valid: boolean;
  issueCode:
    | null
    | 'MODEL_EQUALS_API_KEY'
    | 'MODEL_LOOKS_LIKE_CREDENTIAL'
    | 'MODEL_INVALID_FORMAT';
  warning: string | null;
}

export interface ServerConfigValidation {
  apiKeyConfigured: boolean;
  model: ModelConfigValidation;
  ready: boolean;
}

function getRawApiKey(): string {
  return process.env.GEMINI_API_KEY?.trim() ?? '';
}

function isApiKeyValidFormat(apiKey: string): boolean {
  return Boolean(apiKey && apiKey !== 'MY_GEMINI_API_KEY');
}

export function validateModelConfig(): ModelConfigValidation {
  const rawModel = process.env.GEMINI_MODEL?.trim() ?? '';
  const apiKey = getRawApiKey();

  if (!rawModel) {
    return {
      model: DEFAULT_MODEL,
      source: 'default',
      valid: true,
      issueCode: null,
      warning: null,
    };
  }

  if (apiKey && rawModel === apiKey) {
    return {
      model: DEFAULT_MODEL,
      source: 'fallback',
      valid: false,
      issueCode: 'MODEL_EQUALS_API_KEY',
      warning: `GEMINI_MODEL matches GEMINI_API_KEY and was ignored. Remove or update GEMINI_MODEL in Settings > Secrets. Using safe default ${DEFAULT_MODEL}.`,
    };
  }

  if (SECRET_LIKE_PATTERN.test(rawModel)) {
    return {
      model: DEFAULT_MODEL,
      source: 'fallback',
      valid: false,
      issueCode: 'MODEL_LOOKS_LIKE_CREDENTIAL',
      warning: `GEMINI_MODEL appears to contain an API key or token rather than a model ID and was ignored. Remove or update GEMINI_MODEL in Settings > Secrets. Using safe default ${DEFAULT_MODEL}.`,
    };
  }

  if (!VALID_MODEL_ID_PATTERN.test(rawModel)) {
    return {
      model: DEFAULT_MODEL,
      source: 'fallback',
      valid: false,
      issueCode: 'MODEL_INVALID_FORMAT',
      warning: `GEMINI_MODEL is not a valid Gemini model identifier and was ignored. Set it to a valid model ID such as ${DEFAULT_MODEL} (or leave it unset). Using safe default ${DEFAULT_MODEL}.`,
    };
  }

  const normalizedModel = rawModel.replace(/^models\//, '');
  return {
    model: normalizedModel,
    source: 'env',
    valid: true,
    issueCode: null,
    warning: null,
  };
}

export function validateServerConfig(): ServerConfigValidation {
  const apiKeyConfigured = isApiKeyValidFormat(getRawApiKey());
  const model = validateModelConfig();
  return {
    apiKeyConfigured,
    model,
    ready: apiKeyConfigured,
  };
}

export function getConfiguredModel(): string {
  return validateModelConfig().model;
}

export function isGeminiConfigured(): boolean {
  return isApiKeyValidFormat(getRawApiKey());
}

export function redactSensitiveValues(text: string): string {
  let output = text;
  const apiKey = getRawApiKey();
  const rawModel = process.env.GEMINI_MODEL?.trim() ?? '';

  if (apiKey && apiKey.length >= 6) {
    output = output.split(apiKey).join('[REDACTED]');
  }
  if (rawModel && rawModel.length >= 6 && !VALID_MODEL_ID_PATTERN.test(rawModel)) {
    output = output.split(rawModel).join('[REDACTED]');
  }

  return output
    .replace(/\bAQ\.[A-Za-z0-9._-]{8,}\b/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9._-]{8,}\b/g, '[REDACTED]')
    .replace(/\bya29\.[A-Za-z0-9._-]{8,}\b/g, '[REDACTED]');
}

let cachedClient: GoogleGenAI | null = null;
let cachedKey: string | null = null;

function getClient(): GoogleGenAI {
  const apiKey = getRawApiKey();
  if (!isApiKeyValidFormat(apiKey)) {
    throw new GeminiServiceError(
      503,
      'AI_NOT_CONFIGURED',
      'Memora AI is unavailable because GEMINI_API_KEY is missing or still set to a placeholder on the server. Document uploads, previews, and local keyword search continue to work normally.'
    );
  }
  if (!cachedClient || cachedKey !== apiKey) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedKey = apiKey;
  }
  return cachedClient;
}

export class GeminiServiceError extends Error {
  status: number;
  code: string;
  retryable: boolean;

  constructor(status: number, code: string, message: string, retryable = false) {
    super(redactSensitiveValues(message));
    this.name = 'GeminiServiceError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function classifyGeminiError(err: unknown): GeminiServiceError {
  if (err instanceof GeminiServiceError) {
    return err;
  }

  const raw = err as {
    status?: number;
    statusCode?: number;
    code?: string | number;
    message?: string;
    name?: string;
  };
  const message = redactSensitiveValues(String(raw?.message ?? err ?? 'Unknown error'));
  const lower = message.toLowerCase();
  const statusFromErr =
    typeof raw?.status === 'number'
      ? raw.status
      : typeof raw?.statusCode === 'number'
        ? raw.statusCode
        : typeof raw?.code === 'number'
          ? raw.code
          : 0;

  if (raw?.name === 'AbortError' || lower.includes('timed out') || lower.includes('timeout')) {
    return new GeminiServiceError(
      504,
      'AI_TIMEOUT',
      'The AI request timed out before finishing. Please try again with fewer selected documents or a shorter prompt.',
      true
    );
  }

  if (
    statusFromErr === 401 ||
    lower.includes('401') ||
    lower.includes('unauthenticated') ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key')
  ) {
    return new GeminiServiceError(
      401,
      'AI_UNAUTHORIZED',
      'Authentication with the Gemini API failed. Verify that GEMINI_API_KEY is valid in Settings > Secrets and try again.',
      false
    );
  }

  if (
    statusFromErr === 403 ||
    lower.includes('403') ||
    lower.includes('permission_denied') ||
    lower.includes('forbidden')
  ) {
    return new GeminiServiceError(
      403,
      'AI_FORBIDDEN',
      'Access to the Gemini API or selected model was denied. Check the API key permissions in Settings > Secrets.',
      false
    );
  }

  if (
    statusFromErr === 429 ||
    lower.includes('429') ||
    lower.includes('resource_exhausted') ||
    lower.includes('rate limit') ||
    lower.includes('quota')
  ) {
    return new GeminiServiceError(
      429,
      'AI_RATE_LIMITED',
      'The Gemini API rate or quota limit has been reached. Wait a moment and try again, or verify your quota in Settings > Secrets. Local search and previews remain available.',
      true
    );
  }

  if (statusFromErr === 404 || lower.includes('not_found') || lower.includes('model not found')) {
    const modelCheck = validateModelConfig();
    const hint = modelCheck.valid
      ? `The configured model "${modelCheck.model}" was not found or is unavailable on this endpoint. Set GEMINI_MODEL to "${DEFAULT_MODEL}" or remove it in Settings > Secrets.`
      : `The GEMINI_MODEL configuration is invalid, and fallback model "${modelCheck.model}" was unavailable. Remove or update GEMINI_MODEL in Settings > Secrets.`;
    return new GeminiServiceError(502, 'AI_MODEL_NOT_FOUND', hint, false);
  }

  if (
    lower.includes('fetch failed') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound') ||
    lower.includes('etimedout') ||
    lower.includes('eai_again') ||
    lower.includes('network')
  ) {
    return new GeminiServiceError(
      503,
      'AI_NETWORK_ERROR',
      'Could not connect to the Gemini API due to a network error. Check connectivity and try again shortly. Local document features remain available.',
      true
    );
  }

  if (statusFromErr === 400 || lower.includes('invalid_argument')) {
    return new GeminiServiceError(
      400,
      'AI_INVALID_REQUEST',
      'The Gemini API rejected this request. Try narrowing your selected documents, shortening your prompt, or verifying GEMINI_MODEL is a supported text model.',
      false
    );
  }

  if (
    statusFromErr >= 500 ||
    lower.includes('503') ||
    lower.includes('unavailable') ||
    lower.includes('overloaded')
  ) {
    return new GeminiServiceError(
      503,
      'AI_TEMPORARILY_UNAVAILABLE',
      'The Gemini API is temporarily unavailable or overloaded. Your documents, previews, and local search still work—please try again shortly.',
      true
    );
  }

  return new GeminiServiceError(
    500,
    'AI_REQUEST_FAILED',
    'An unexpected error occurred while generating the AI response. Please try again.',
    false
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new GeminiServiceError(504, 'AI_TIMEOUT', 'The AI request timed out.', true));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

const inFlightRequests = new Map<string, Promise<unknown>>();

function canonicalDedupeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalDedupeJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalDedupeJson(obj[k])}`).join(',')}}`;
}

export function createDedupeKey(namespace: string, payload: unknown): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${namespace}:${canonicalDedupeJson(payload)}`)
    .digest('hex');
  return hash;
}

export async function runWithDedupe<T>(
  namespace: string,
  payload: unknown,
  task: () => Promise<T>
): Promise<T> {
  const key = createDedupeKey(namespace, payload);
  const existing = inFlightRequests.get(key) as Promise<T> | undefined;
  if (existing) {
    return existing;
  }

  const wrapped = task().finally(() => {
    inFlightRequests.delete(key);
  });
  inFlightRequests.set(key, wrapped);
  return wrapped;
}

export async function runWithRetry<T>(operation: () => Promise<T>): Promise<T> {
  let lastError: GeminiServiceError | null = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      return await withTimeout(operation(), REQUEST_TIMEOUT_MS);
    } catch (err) {
      const classified = classifyGeminiError(err);
      lastError = classified;
      if (!classified.retryable || attempt === MAX_RETRIES) {
        throw classified;
      }
      const jitter = Math.floor(Math.random() * 250);
      const delayMs = BASE_RETRY_DELAY_MS * Math.pow(2, attempt) + jitter;
      await sleep(delayMs);
    }
  }

  throw (
    lastError ??
    new GeminiServiceError(500, 'AI_REQUEST_FAILED', 'Unable to complete the AI request.')
  );
}

function safeParseJson<T>(rawText: string): T {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new GeminiServiceError(
      502,
      'AI_EMPTY_RESPONSE',
      'The AI service returned an empty response. Please try again.'
    );
  }

  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (fenced && fenced[1]) {
      try {
        return JSON.parse(fenced[1].trim()) as T;
      } catch {
        // Fall through to error
      }
    }
    throw new GeminiServiceError(
      502,
      'AI_INVALID_JSON',
      'The AI response could not be structured properly. Please try again.'
    );
  }
}

export async function generateStructuredJson<T>(params: {
  systemInstruction: string;
  input: string;
  schema: Record<string, unknown>;
}): Promise<{ data: T; model: string }> {
  const model = getConfiguredModel();
  const ai = getClient();

  const text = await runWithRetry(async () => {
    const interaction = await ai.interactions.create({
      model,
      system_instruction: params.systemInstruction,
      input: params.input,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: params.schema,
      },
    });
    return interaction.output_text ?? '';
  });

  const data = safeParseJson<T>(text);
  return { data, model };
}
