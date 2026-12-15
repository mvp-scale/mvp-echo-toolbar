/**
 * Whisper Remote Engine - Cloud-based STT
 * Enhanced with improved hallucination removal
 */

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const fetch = require('node-fetch');

// Read version from package.json so it stays in sync with builds
const APP_VERSION = require('../../package.json').version;
const USER_AGENT = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 MVP-Echo-Toolbar/${APP_VERSION}`;

const BASE_HEADERS = {
  'User-Agent': USER_AGENT,
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Connection': 'keep-alive',
  'Cache-Control': 'no-cache',
};

class WhisperRemoteEngine {
  constructor() {
    this.endpointUrl = null;
    this.apiKey = null;
    this.selectedModel = 'gpu-english';
    this.language = null;
    this.isConfigured = false;
    this.configPath = path.join(app.getPath('userData'), 'toolbar-endpoint-config.json');
    this.maxRetries = 2;

    this.loadConfig();
  }

  /**
   * Build request headers with auth if configured
   */
  getRequestHeaders(extra = {}) {
    const headers = { ...BASE_HEADERS, ...extra };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  /**
   * Fetch with retry for transient network errors (502, 503, 504, timeouts)
   */
  async fetchWithRetry(url, options, retries = this.maxRetries) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await fetch(url, options);

        // Retry on transient server errors
        if (response.status >= 502 && response.status <= 504 && attempt < retries) {
          const delay = Math.pow(2, attempt) * 1000; // 1s, 2s
          console.log(`MVP-Echo: HTTP ${response.status}, retrying in ${delay}ms (attempt ${attempt + 1}/${retries})`);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }

        return response;
      } catch (error) {
        // Retry on network errors (timeout, connection reset)
        if (attempt < retries && (error.type === 'system' || error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT')) {
          const delay = Math.pow(2, attempt) * 1000;
          console.log(`MVP-Echo: Network error (${error.code || error.type}), retrying in ${delay}ms (attempt ${attempt + 1}/${retries})`);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
        throw error;
      }
    }
  }

  loadConfig() {
    try {
      if (fs.existsSync(this.configPath)) {
        const config = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
        this.endpointUrl = config.endpointUrl || null;
        this.apiKey = config.apiKey || null;
        this.selectedModel = config.selectedModel || 'gpu-english';
        this.language = config.language || null;
        this.isConfigured = !!this.endpointUrl;
        console.log('MVP-Echo Toolbar: Loaded endpoint config:', this.endpointUrl);
      }
    } catch (error) {
      console.error('Failed to load endpoint config:', error);
    }
  }

  saveConfig() {
    try {
      const config = {
        endpointUrl: this.endpointUrl,
        apiKey: this.apiKey,
        selectedModel: this.selectedModel,
        language: this.language
      };
      fs.writeFileSync(this.configPath, JSON.stringify(config, null, 2));
      console.log('MVP-Echo Toolbar: Saved endpoint config');
    } catch (error) {
      console.error('Failed to save endpoint config:', error);
    }
  }

  async testConnection() {
    if (!this.endpointUrl) {
      return { success: false, error: 'No endpoint configured' };
    }

    try {
      const baseUrl = this.endpointUrl.replace('/v1/audio/transcriptions', '');
      const healthUrl = `${baseUrl}/health`;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);

      try {
        const response = await fetch(healthUrl, {
          method: 'GET',
          signal: controller.signal,
          headers: this.getRequestHeaders()
        });

        clearTimeout(timeoutId);

        if (response.ok) {
          try {
            const modelsResponse = await fetch(`${baseUrl}/v1/models`, {
              headers: this.getRequestHeaders()
            });
            const modelsData = await modelsResponse.json();
            const availableModels = modelsData.data?.map(m => m.id) || [];

            return {
              success: true,
              device: 'cloud',
              models: availableModels,
              modelCount: availableModels.length
            };
          } catch (e) {
            return { success: true, device: 'cloud' };
          }
        } else {
          const errorText = await response.text().catch(() => 'Unknown error');
          return { success: false, error: `Health check failed: HTTP ${response.status}` };
        }
      } catch (fetchError) {
        clearTimeout(timeoutId);
        if (fetchError.name === 'AbortError') {
          return { success: false, error: 'Connection timeout - server not responding' };
        }
        throw fetchError;
      }
    } catch (error) {
      let errorMessage = error.message;
      if (error.code === 'ECONNREFUSED') {
        errorMessage = 'Connection refused - server may be offline';
      } else if (error.code === 'ENOTFOUND') {
        errorMessage = 'Server not found - check the URL';
      }
      return { success: false, error: errorMessage };
    }
  }

  async transcribe(audioFilePath, options = {}) {
    if (!this.isConfigured) {
      throw new Error('Cloud endpoint not configured. Please configure in Settings.');
    }

    const startTime = Date.now();

    try {
      const audioBuffer = fs.readFileSync(audioFilePath);

      const FormData = require('form-data');
      const formData = new FormData();

      formData.append('file', audioBuffer, {
        filename: 'recording.webm',
        contentType: 'audio/webm'
      });

      const model = options.model || this.selectedModel;
      formData.append('model', model);
      formData.append('response_format', 'verbose_json');

      // Anti-hallucination parameters (per-request, legacy — ignored by Parakeet TDT server)
      formData.append('temperature', '0');
      formData.append('vad_filter', 'true');
      formData.append('condition_on_previous_text', 'false');
      formData.append('hallucination_silence_threshold', '2');
      formData.append('log_prob_threshold', '-0.5');
      formData.append('compression_ratio_threshold', '2.0');
      formData.append('no_speech_threshold', '0.6');
      formData.append('beam_size', '5');
      formData.append('repetition_penalty', '1.15');

      // Force language to avoid misdetection-triggered hallucinations
      formData.append('language', options.language || this.language || 'en');

      const formHeaders = formData.getHeaders();
      const headers = this.getRequestHeaders(formHeaders);

      const response = await this.fetchWithRetry(this.endpointUrl, {
        method: 'POST',
        headers: headers,
        body: formData,
        timeout: 120000, // 2 min for large audio
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}: ${response.statusText}${errorBody ? ` - ${errorBody}` : ''}`);
      }

      const result = await response.json();
      const processingTime = Date.now() - startTime;

      // Detect language
      let detectedLanguage = result.language
        || result.detected_language
        || result.lang
        || result.detected_lang
        || (result.segments && result.segments[0]?.language)
        || 'en';

      const languageMap = {
        'english': 'en', 'spanish': 'es', 'french': 'fr', 'german': 'de',
        'chinese': 'zh', 'japanese': 'ja', 'italian': 'it', 'portuguese': 'pt',
        'russian': 'ru', 'korean': 'ko', 'dutch': 'nl', 'polish': 'pl',
        'arabic': 'ar', 'hindi': 'hi', 'turkish': 'tr', 'vietnamese': 'vi',
        'thai': 'th', 'indonesian': 'id', 'swedish': 'sv', 'danish': 'da',
        'norwegian': 'no', 'finnish': 'fi'
      };

      const langLower = detectedLanguage.toLowerCase();
      if (languageMap[langLower]) {
        detectedLanguage = languageMap[langLower];
      }

      // Get text - try segment-level filtering first if available
      let text = '';
      if (result.segments && Array.isArray(result.segments)) {
        // Filter out segments with high no_speech probability
        const validSegments = result.segments.filter(seg => {
          if (seg.no_speech_prob !== undefined && seg.no_speech_prob > 0.6) {
            console.log(`Filtered silent segment (no_speech_prob=${seg.no_speech_prob.toFixed(2)}, ${seg.text?.length ?? 0} chars)`);
            return false;
          }
          return true;
        });

        // Deduplicate consecutive identical segments (decoder loop detection)
        const deduped = this.deduplicateSegments(validSegments);
        text = deduped.map(seg => seg.text).join('').trim();
      }

      // Fallback to plain text field if no segments or empty result
      if (!text) {
        text = result.text || result.transcription || '';
      }

      // Apply hallucination removal pipeline
      text = this.removeRepetitions(text);
      text = this.removeTrailingPhraseRepetitions(text);
      text = this.removeKnownHallucinations(text);

      return {
        text: text,
        language: detectedLanguage,
        duration: result.duration || 0,
        processingTime: processingTime,
        engine: `cloud (${model.split('/').pop()})`,
        model: model
      };

    } catch (error) {
      console.error('Cloud transcription failed:', error);
      throw new Error(`Cloud transcription failed: ${error.message}`);
    }
  }

  getConfig() {
    return {
      endpointUrl: this.endpointUrl,
      apiKey: this.apiKey,
      selectedModel: this.selectedModel,
      language: this.language,
      isConfigured: this.isConfigured
    };
  }

  /**
   * Remove hallucinated sentence repetitions from transcription text
   * Detects and removes repeated sentences like "Thank you. Thank you. Thank you..."
   */
  removeRepetitions(text) {
    if (!text || text.length < 20) return text;

    const sentences = text.split(/(?<=[.!?])\s+/);
    if (sentences.length < 2) return text;

    // Normalize: strip trailing punctuation and whitespace for comparison
    const norm = (s) => s.trim().toLowerCase().replace(/[.!?,;:]+$/, '').trim();

    // Check for repeated sentences at the end
    const lastNorm = norm(sentences[sentences.length - 1]);
    let repeatCount = 0;

    for (let i = sentences.length - 1; i >= 0; i--) {
      if (norm(sentences[i]) === lastNorm) {
        repeatCount++;
      } else {
        break;
      }
    }

    // If 2+ repetitions at end, keep only one
    if (repeatCount > 1) {
      const cleanSentences = sentences.slice(0, sentences.length - repeatCount + 1);
      console.log(`Removed ${repeatCount - 1} repeated sentences (${lastNorm.length} chars each)`);
      return cleanSentences.join(' ');
    }

    return text;
  }

  /**
   * Remove trailing phrase repetitions (2-5 word phrases repeated at end)
   * Example: "the quick brown fox the quick brown fox" → "the quick brown fox"
   */
  removeTrailingPhraseRepetitions(text) {
    if (!text || text.length < 10) return text;

    const words = text.trim().split(/\s+/);
    if (words.length < 4) return text;

    // Check phrase lengths from 2 to 15 words (Whisper loops are often 6-12 word phrases)
    for (let phraseLen = 2; phraseLen <= Math.min(15, Math.floor(words.length / 2)); phraseLen++) {
      const lastPhrase = words.slice(-phraseLen).join(' ').toLowerCase();
      let repeatCount = 0;

      // Count how many times this phrase repeats at the end
      for (let i = words.length; i >= phraseLen; i -= phraseLen) {
        const chunk = words.slice(i - phraseLen, i).join(' ').toLowerCase();
        if (chunk === lastPhrase) {
          repeatCount++;
        } else {
          break;
        }
      }

      // If phrase repeats 2+ times at end, keep only one
      if (repeatCount > 1) {
        const keepWords = words.slice(0, words.length - (repeatCount - 1) * phraseLen);
        console.log(`Removed ${repeatCount - 1} trailing phrase repetitions (${lastPhrase.length} chars each)`);
        return keepWords.join(' ');
      }
    }

    return text;
  }

  /**
   * Remove known Whisper hallucination patterns
   * Filters out entire-text hallucinations and strips trailing hallucination patterns
   */
  removeKnownHallucinations(text) {
    if (!text) return text;

    const trimmed = text.trim();

    // Known full-text hallucinations (entire output is just this)
    const fullTextHallucinations = [
      'thank you.',
      'thanks for watching.',
      'bye.',
      'you',
      'thank you for watching.',
      'thanks for watching!',
      'the end.',
      'subscribe.',
      '...',
      '. . .',
      'you.',
    ];

    if (fullTextHallucinations.includes(trimmed.toLowerCase())) {
      console.log(`Filtered full-text hallucination (${trimmed.length} chars)`);
      return '';
    }

    // Strip trailing hallucination patterns (these commonly appear at the end of real text)
    const trailingPatterns = [
      /\s*Thank you\.?\s*$/i,
      /\s*Thanks for watching\.?\s*$/i,
      /\s*Bye\.?\s*$/i,
      /\s*The end\.?\s*$/i,
      /\s*Subscribe\.?\s*$/i,
      /\s*\.{3,}\s*$/,
    ];

    let cleaned = trimmed;
    for (const pattern of trailingPatterns) {
      cleaned = cleaned.replace(pattern, '');
    }

    if (cleaned !== trimmed) {
      console.log(`Stripped trailing hallucination: ${trimmed.length} -> ${cleaned.length} chars`);
    }

    return cleaned.trim();
  }

  /**
   * Deduplicate consecutive segments with identical text (decoder loop detection)
   * Whisper's decoder sometimes emits the same segment repeatedly when stuck in a loop.
   * Keep the first occurrence in any run of duplicates.
   */
  deduplicateSegments(segments) {
    if (!segments || segments.length < 2) return segments;

    const norm = (s) => (s || '').trim().toLowerCase().replace(/[.!?,;:]+$/, '').trim();
    const result = [segments[0]];
    let dupeCount = 0;

    for (let i = 1; i < segments.length; i++) {
      if (norm(segments[i].text) === norm(segments[i - 1].text)) {
        dupeCount++;
      } else {
        result.push(segments[i]);
      }
    }

    if (dupeCount > 0) {
      console.log(`Deduplicated ${dupeCount} repeated segment(s) from ${segments.length} total`);
    }

    return result;
  }
}

module.exports = WhisperRemoteEngine;
