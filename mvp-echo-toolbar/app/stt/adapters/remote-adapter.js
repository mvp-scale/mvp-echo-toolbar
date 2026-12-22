/**
 * RemoteAdapter -- HTTP client adapter for the MVP-Bridge server.
 *
 * Implements the Engine Port contract by talking to the server's
 * OpenAI-compatible API endpoints:
 *   GET  /health                  - server health check
 *   GET  /v1/models               - list available models
 *   POST /v1/models/switch        - switch active model
 *   POST /v1/audio/transcriptions - transcribe audio file
 *
 * Configuration is persisted to `toolbar-endpoint-config.json` in the
 * Electron userData directory, maintaining backward compatibility with
 * the previous whisper-remote.js config file.
 */

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const fetch = require('node-fetch');
const { log } = require('../../main/logger');
const { DEADLINES } = require('../deadlines');
const { writeJsonAtomic } = require('../atomic-json');
const { loadConfigJson } = require('../config-store');
const { isBareAddress, validateEndpointUrl, transcriptionUrl, serverBaseUrl } = require('../endpoint-url');

// Read version from package.json so it stays in sync with builds
const APP_VERSION = (() => {
  try {
    return require('../../../package.json').version;
  } catch (_e) {
    return '0.0.0';
  }
})();

const USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 MVP-Echo-Toolbar/${APP_VERSION}`;

const BASE_HEADERS = {
  'User-Agent': USER_AGENT,
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Connection': 'keep-alive',
  'Cache-Control': 'no-cache',
};

/**
 * Map full language names (as returned by some backends) to ISO 639-1 codes.
 */
const LANGUAGE_MAP = {
  'english': 'en', 'spanish': 'es', 'french': 'fr', 'german': 'de',
  'chinese': 'zh', 'japanese': 'ja', 'italian': 'it', 'portuguese': 'pt',
  'russian': 'ru', 'korean': 'ko', 'dutch': 'nl', 'polish': 'pl',
  'arabic': 'ar', 'hindi': 'hi', 'turkish': 'tr', 'vietnamese': 'vi',
  'thai': 'th', 'indonesian': 'id', 'swedish': 'sv', 'danish': 'da',
  'norwegian': 'no', 'finnish': 'fi',
};

class RemoteAdapter {
  constructor() {
    this.endpointUrl = null;
    /** 'http' or 'https', found by asking, when the address was typed without one. */
    this.scheme = null;
    this.apiKey = null;
    this.selectedModel = 'gpu-english';
    this.language = null;
    this.isConfigured = false;
    this.configPath = path.join(app.getPath('userData'), 'toolbar-endpoint-config.json');
    this.maxRetries = 2;
    this.retryBaseDelayMs = 1000;
    /** The config file could not be read, so what is in it is unknown. */
    this._unread = false;
    /** getConfig() last answered without having read the file. */
    this._shownUnread = false;
    /** Keys removed or replaced since the last successful save. */
    this._replacedKeys = [];

    this._loadConfig();
  }

  // ── Engine Port: transcribe ──

  /**
   * Transcribe an audio file by POSTing it to the remote server.
   *
   * @param {string} audioFilePath - Absolute path to the audio file on disk.
   * @param {Object} [options]
   * @param {string} [options.model]    - Model ID override.
   * @param {string} [options.language] - Language code override.
   * @returns {Promise<{text: string, language: string, duration: number, processingTime: number, engine: string, model: string}>}
   */
  async transcribe(audioFilePath, options = {}) {
    if (!this.isConfigured) {
      throw new Error('Remote endpoint not configured. Please configure in Settings.');
    }

    const startTime = Date.now();

    try {
      await this._findScheme();
      const audioBuffer = fs.readFileSync(audioFilePath);

      const FormData = require('form-data');
      const model = options.model || this.selectedModel;

      // A factory, because sending a multipart body consumes it. Re-sending the
      // same one left the retry waiting for bytes that never came (EN-01).
      const buildRequest = () => {
        const formData = new FormData();
        formData.append('file', audioBuffer, {
          // WebM is what batch dictation records; live chunks pass their WAV's own name.
          filename: options.filename || 'recording.webm',
          contentType: options.contentType || 'audio/webm',
        });
        formData.append('model', model);
        formData.append('response_format', 'verbose_json');
        formData.append('language', options.language || this.language || 'en');
        return {
          method: 'POST',
          headers: this._getRequestHeaders(formData.getHeaders()),
          body: formData,
          timeout: 120000, // 2 min for large audio
        };
      };

      const response = await this._fetchWithRetry(transcriptionUrl(this._address()), buildRequest);

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        throw new Error(
          `HTTP ${response.status}: ${response.statusText}${errorBody ? ` - ${errorBody}` : ''}`
        );
      }

      let result;
      try {
        result = await response.json();
      } catch (error) {
        // The parser's message quotes the body, which may be the dictated text.
        if (error.type !== 'invalid-json') throw error;
        throw new Error('The server replied with something that is not JSON - check the endpoint address');
      }
      const processingTime = Date.now() - startTime;

      // Extract text -- prefer top-level text field (Parakeet TDT returns it cleanly)
      let text = result.text || result.transcription || '';

      // Detect language
      let detectedLanguage = result.language
        || result.detected_language
        || result.lang
        || result.detected_lang
        || 'en';

      const langLower = detectedLanguage.toLowerCase();
      if (LANGUAGE_MAP[langLower]) {
        detectedLanguage = LANGUAGE_MAP[langLower];
      }

      return {
        text: text.trim(),
        language: detectedLanguage,
        duration: result.duration || 0,
        processingTime: processingTime,
        engine: `remote (${model.split('/').pop()})`,
        model: model,
      };

    } catch (error) {
      log('RemoteAdapter: transcription failed:', error);
      throw new Error(`Remote transcription failed: ${error.message}`);
    }
  }

  // ── Engine Port: isAvailable ──

  /**
   * Check whether the remote server is reachable.
   * @returns {Promise<boolean>}
   */
  /**
   * Check whether the remote server is reachable and authenticated.
   * Hits /v1/models (authenticated endpoint) to verify both connectivity and API key.
   *
   * @returns {Promise<{available: boolean, error?: string}>}
   */
  async isAvailable() {
    if (!this.endpointUrl) return { available: false, error: 'No endpoint configured' };
    const address = validateEndpointUrl(this.endpointUrl);
    if (!address.ok) return { available: false, status: null, error: address.error };
    if (!isBareAddress(this.endpointUrl)) return this._probe(this._getBaseUrl());

    // https first, and once it has worked only https: a key must not go in the clear to a server that offers better.
    const typed = this.endpointUrl;
    let result;
    for (const scheme of { http: ['http', 'https'], https: ['https'] }[this.scheme] || ['https', 'http']) {
      result = await this._probe(serverBaseUrl(`${scheme}://${typed}`));
      if (result.status != null) {
        // 400 is also what an https server says to plain http.
        if (result.status !== 400 && this.endpointUrl === typed && this.scheme !== scheme) {
          this.scheme = scheme;
          if (!this._unread) this._saveConfig();
        }
        break;
      }
      if (!result.wrongScheme) break;   // refused, timed out, bad certificate: the other scheme will not help
    }
    return result;
  }

  /** One GET /v1/models: what answered, in words for the user. */
  async _probe(baseUrl) {
    try {
      const headers = this._getRequestHeaders();
      // Stays armed until the body is read, not just until headers arrive.
      const deadline = this._queryDeadline();

      try {
        const response = await fetch(`${baseUrl}/v1/models`, {
          method: 'GET',
          signal: deadline.signal,
          headers,
        });

        // The status code is carried out so callers can tell a REJECTION from a
        // failure to reach anything. A 200 here is not proof the key was
        // accepted — a server that ignores keys answers 200 to everyone — but a
        // 401/403 is definitive proof it was refused.
        if (response.ok) {
          let modelCount = null;
          let modelNames = [];
          try {
            const body = await deadline.guard(response.json());
            if (Array.isArray(body?.data)) {
              modelCount = body.data.length;
              modelNames = body.data.map((m) => m?.label || m?.id).filter((n) => typeof n === 'string');
            }
          } catch (_e) {
            // A 200 with an unparseable body still means the host answered.
          }
          return { available: true, status: response.status, modelCount, modelNames };
        }
        if (response.status === 401 || response.status === 403) {
          return { available: false, status: response.status, error: 'API key rejected' };
        }
        return { available: false, status: response.status, error: `Server returned HTTP ${response.status}` };
      } catch (fetchError) {
        if (fetchError.name === 'AbortError') {
          return { available: false, status: null, error: 'Connection timeout' };
        }
        if (fetchError.code === 'ECONNREFUSED') {
          return { available: false, status: null, error: 'Connection refused - server may be offline' };
        }
        if (fetchError.code === 'ENOTFOUND') {
          return { available: false, status: null, error: 'Server not found - check the URL' };
        }
        // The library's wording goes to the log; the user gets plain words.
        log('RemoteAdapter: connection check failed:', fetchError.message);
        const certificate = /CERT|SIGNATURE/.test(fetchError.code || '');
        return {
          available: false,
          status: null,
          // Only "that is not TLS": a dropped connection must not send the key over http.
          wrongScheme: /^(EPROTO|ERR_SSL_)/.test(fetchError.code || ''),
          error: certificate
            ? "The server's security certificate was not accepted"
            : 'Could not reach the server - check the address',
        };
      } finally {
        deadline.done();
      }
    } catch (_error) {
      return { available: false, status: null, error: _error.message };
    }
  }

  // ── Engine Port: getHealth ──

  /**
   * Return detailed health information from the remote server.
   * @returns {Promise<{adapter: string, state: string, model: string|null, extra: Object}>}
   */
  async getHealth() {
    if (!this.endpointUrl) {
      return { adapter: 'remote', state: 'unavailable', model: null };
    }

    try {
      await this._findScheme();
      const baseUrl = this._getBaseUrl();
      const deadline = this._queryDeadline();

      let healthData = null;
      let modelsData = null;

      try {
        const healthResponse = await fetch(`${baseUrl}/health`, {
          method: 'GET',
          signal: deadline.signal,
          headers: this._getRequestHeaders(),
        });

        if (!healthResponse.ok) {
          return { adapter: 'remote', state: 'error', model: null };
        }

        healthData = await deadline.guard(healthResponse.json());
      } catch (fetchError) {
        if (fetchError.name === 'AbortError' || fetchError.name === 'DeadlineError') {
          return { adapter: 'remote', state: 'unavailable', model: null, error: 'Connection timeout' };
        }
        return { adapter: 'remote', state: 'unavailable', model: null, error: fetchError.message };
      } finally {
        deadline.done();
      }

      // Fetch models list for additional context
      const modelsDeadline = this._queryDeadline();
      try {
        const modelsResponse = await fetch(`${baseUrl}/v1/models`, {
          signal: modelsDeadline.signal,
          headers: this._getRequestHeaders(),
        });
        modelsData = await modelsDeadline.guard(modelsResponse.json());
      } catch (_e) {
        // Models list is supplementary; health check still succeeds
      } finally {
        modelsDeadline.done();
      }

      // Two health shapes are in the wild and both must read correctly.
      //
      //   older: {"status":"ok"}
      //   newer: {"status":"ok","engine":{"state":"loaded","model_id":"…",…}}
      //
      // Keying only on the nested engine object reported a perfectly healthy
      // older server as "degraded", because the key it looked for did not exist
      // yet. Fall back to the top-level status when there is no engine block.
      const engineStatus = healthData.engine || {};
      const loadedModel = engineStatus.model_id || null;
      const state = engineStatus.state
        ? (engineStatus.state === 'loaded' ? 'loaded' : 'degraded')
        : (healthData.status === 'ok' ? 'loaded' : 'degraded');

      return {
        adapter: 'remote',
        state: state,
        model: loadedModel,
        extra: {
          server: healthData,
          modelCount: modelsData?.data?.length || 0,
        },
      };

    } catch (error) {
      let errorMessage = error.message;
      if (error.code === 'ECONNREFUSED') {
        errorMessage = 'Connection refused - server may be offline';
      } else if (error.code === 'ENOTFOUND') {
        errorMessage = 'Server not found - check the URL';
      }
      return { adapter: 'remote', state: 'unavailable', model: null, error: errorMessage };
    }
  }

  // ── Engine Port: switchModel ──

  /**
   * Ask the remote server to switch to a different model.
   * @param {string} modelId
   * @returns {Promise<void>}
   */
  async switchModel(modelId) {
    if (!this.endpointUrl) {
      throw new Error('Remote endpoint not configured.');
    }

    await this._findScheme();
    const baseUrl = this._getBaseUrl();

    const response = await this._fetchWithRetry(`${baseUrl}/v1/models/switch`, {
      method: 'POST',
      headers: this._getRequestHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model_id: modelId }),
      timeout: 60000, // Model switch can take a while
    });

    if (!response.ok) {
      const body = await response.json().catch(() => ({}));

      // Tell "this server has no switch route" apart from "this server refused
      // that model". Both are 404, but only the second is about the user's
      // choice. FastAPI answers an unrouted path with exactly {"detail":"Not
      // Found"}, whereas the bridge's own model rejection carries a message.
      // Older deployments have no /v1/models/switch at all and serve a single
      // model, so switching is not a thing to fail at — there is nothing to
      // switch between.
      if (response.status === 404 && body.detail === 'Not Found' && !body.error) {
        const err = new Error('This server does not support switching models');
        err.unsupported = true;
        throw err;
      }

      throw new Error(body.error || body.detail || `Model switch failed: HTTP ${response.status}`);
    }

    // Update local config to track the newly selected model
    this.selectedModel = modelId;
    this._saveConfig();
  }

  // ── Engine Port: listModels ──

  /**
   * List models available on the remote server.
   * @returns {Promise<Array<{id: string, label: string, group: string, state: string}>>}
   */
  async listModels() {
    if (!this.endpointUrl) {
      return [];
    }

    try { await this._findScheme(); } catch (_error) { return []; }
    const deadline = this._queryDeadline();
    try {
      const baseUrl = this._getBaseUrl();
      const response = await fetch(`${baseUrl}/v1/models`, {
        signal: deadline.signal,
        headers: this._getRequestHeaders(),
      });

      if (!response.ok) return [];

      const data = await deadline.guard(response.json());
      const models = data.data || [];

      return models.map((m) => ({
        id: m.id,
        label: m.label || m.id,
        group: m.group || 'gpu',
        state: m.active ? 'loaded' : 'available',
      }));
    } catch (_error) {
      return [];
    } finally {
      deadline.done();
    }
  }

  // ── Engine Port: getConfig ──

  /**
   * Return the current adapter configuration.
   * @returns {{endpointUrl: string|null, apiKey: string|null, selectedModel: string, language: string|null, isConfigured: boolean}}
   */
  getConfig() {
    if (this._unread) this._loadConfig({ retry: true });
    this._shownUnread = this._unread;
    return {
      endpointUrl: this.endpointUrl,
      apiKey: this.apiKey,
      selectedModel: this.selectedModel,
      language: this.language,
      isConfigured: this.isConfigured,
    };
  }

  // ── Engine Port: configure ──

  /**
   * Update adapter configuration and persist to disk.
   * @returns {boolean} whether it reached the disk.
   * @param {Object} config
   * @param {string} [config.endpointUrl]
   * @param {string} [config.apiKey]
   * @param {string} [config.selectedModel]
   * @param {string} [config.language]
   */
  configure(update) {
    // Read the file first if that has not worked yet, so the save builds on it.
    if (this._unread) this._loadConfig({ retry: true });
    const config = { ...update };
    // A form filled while the file was unknown shows blanks nobody chose.
    if (this._shownUnread) {
      for (const field of ['endpointUrl', 'apiKey', 'language']) {
        if (!config[field]) delete config[field];
      }
    }
    const previousKey = this.apiKey;
    const previousUrl = this.endpointUrl;
    if (config.endpointUrl !== undefined) this.endpointUrl = (config.endpointUrl || '').trim() || null;
    if (this.endpointUrl !== previousUrl) this.scheme = null;
    if (config.apiKey !== undefined) this.apiKey = (config.apiKey || '').trim() || null;
    if (config.selectedModel !== undefined) this.selectedModel = config.selectedModel;
    if (config.model !== undefined) this.selectedModel = config.model;
    if (config.language !== undefined) this.language = config.language || null;
    this.isConfigured = !!this.endpointUrl;
    if (this._unread) {
      log('RemoteAdapter: config not saved: the file cannot be read right now');
      return false;
    }
    if (this.apiKey !== previousKey) this._replacedKeys.push(previousKey);
    return this._saveConfig();
  }

  // ── Private helpers ──

  /**
   * Derive the server base URL from the configured endpoint URL.
   * @returns {string}
   */
  _getBaseUrl() {
    return serverBaseUrl(this._address());
  }

  /** The saved address with its scheme. */
  _address() {
    return isBareAddress(this.endpointUrl) ? `${this.scheme || 'https'}://${this.endpointUrl}` : this.endpointUrl;
  }

  /** Before a request: an address typed without a scheme needs one found once. */
  async _findScheme() {
    if (!isBareAddress(this.endpointUrl) || this.scheme) return;
    const result = await this.isAvailable();
    if (!this.scheme) throw new Error(result.error);
  }

  /**
   * Build request headers, merging base headers with optional extras and auth.
   * @param {Object} [extra]
   * @returns {Object}
   */
  _getRequestHeaders(extra = {}) {
    const headers = { ...BASE_HEADERS, ...extra };
    // fetch would refuse it too, but with the whole key in the message.
    if (this.apiKey && !/^[\x20-\x7e]+$/.test(this.apiKey)) {
      throw new Error('The API key contains a character that cannot be sent. Paste it again.');
    }
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  /**
   * One REMOTE_QUERY_MS budget for a small request: `signal` aborts the socket,
   * `guard` bounds a body read, `done` must run once the body has been consumed.
   * Expiry means "unknown right now"; nothing about the endpoint is saved.
   */
  _queryDeadline() {
    const controller = new AbortController();
    const ms = DEADLINES.REMOTE_QUERY_MS;
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const error = new Error(`remote query timed out after ${ms}ms`);
        error.name = 'DeadlineError';
        reject(error);
      }, ms);
    });
    expired.catch(() => {}); // only observed while a guard() is racing it
    return {
      signal: controller.signal,
      guard: (promise) => Promise.race([promise, expired]),
      done: () => clearTimeout(timer),
    };
  }

  /**
   * Fetch with automatic retry on transient errors (500-504, network issues).
   * Uses exponential backoff: 1s, 2s.
   *
   * @param {string} url
   * @param {Object|Function} options - Fetch options, or a function building a
   *   fresh set per attempt (required for a stream body, which is consumed).
   * @param {number} [retries] - Max retry count (default: this.maxRetries).
   * @returns {Promise<Response>}
   */
  async _fetchWithRetry(url, options, retries = this.maxRetries) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await fetch(url, typeof options === 'function' ? options() : options);

        // Retry on transient server errors
        if (response.status >= 500 && response.status <= 504 && attempt < retries) {
          response.body?.resume?.(); // discard, so the socket is released
          const delay = Math.pow(2, attempt) * this.retryBaseDelayMs;
          log(
            `RemoteAdapter: HTTP ${response.status}, retrying in ${delay}ms (attempt ${attempt + 1}/${retries})`
          );
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }

        return response;
      } catch (error) {
        // Retry on network errors (timeout, connection reset)
        if (
          attempt < retries &&
          (error.type === 'system' || error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT')
        ) {
          const delay = Math.pow(2, attempt) * this.retryBaseDelayMs;
          log(
            `RemoteAdapter: Network error (${error.code || error.type}), retrying in ${delay}ms (attempt ${attempt + 1}/${retries})`
          );
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Load configuration from disk.
   * @param {object} [options]
   * @param {boolean} [options.retry] a later attempt: if the file still cannot
   *   be read, keep what is in memory.
   */
  _loadConfig({ retry = false } = {}) {
    try {
      const { value: config, source } = loadConfigJson(this.configPath, 'RemoteAdapter config');
      this._unread = source === 'unreadable';
      if (config && !(retry && this._unread)) {
        this.endpointUrl = (config.endpointUrl || '').trim() || null;
        this.scheme = ['http', 'https'].includes(config.scheme) ? config.scheme : null;
        this.apiKey = (config.apiKey || '').trim() || null;
        this.selectedModel = config.selectedModel || 'gpu-english';
        this.language = config.language || null;
        this.isConfigured = !!this.endpointUrl;
        log('RemoteAdapter: Loaded config:', this.endpointUrl);
      }
    } catch (error) {
      log('RemoteAdapter: Failed to load config:', error);
    }
  }

  /**
   * Persist current configuration to disk.
   */
  _saveConfig() {
    try {
      const config = {
        endpointUrl: this.endpointUrl,
        ...(this.scheme ? { scheme: this.scheme } : {}),
        apiKey: this.apiKey,
        selectedModel: this.selectedModel,
        language: this.language,
      };
      writeJsonAtomic(this.configPath, config, { replacedSecrets: this._replacedKeys });
      this._replacedKeys = [];
      log('RemoteAdapter: Saved config');
      return true;
    } catch (error) {
      log('RemoteAdapter: Failed to save config:', error);
      return false;
    }
  }
}

module.exports = RemoteAdapter;
