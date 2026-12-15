/**
 * Simple file-based cache manager for extraction schemas
 * Stores and retrieves cached extraction methods to avoid repeated AI calls
 * Respects XDG Base Directory specification
 */

import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import logger from '../utils/logger.js';
import { inferUrlPattern } from './CacheUtils.js';
import { redactedJson } from '../utils/secrets.js';

const CACHE_ENABLED = process.env.CACHE_ENABLED !== 'false';
const MAX_FAILURES = parseInt(process.env.CACHE_MAX_FAILURES || '3');
const DEFAULT_EXTRACT_TTL_DAYS = 7;
const DEFAULT_PLAN_TTL_DAYS = 7;

/** Extract-map TTL in ms (CACHE_EXTRACT_TTL_DAYS, default 7; <=0 never expires). */
function getExtractTtlMs() {
  const days = parseFloat(process.env.CACHE_EXTRACT_TTL_DAYS ?? DEFAULT_EXTRACT_TTL_DAYS);
  return Number.isFinite(days) ? days * 86400000 : DEFAULT_EXTRACT_TTL_DAYS * 86400000;
}

/** Task-plan TTL in ms (CACHE_PLAN_TTL_DAYS, default 7; <=0 never expires). */
function getPlanTtlMs() {
  const days = parseFloat(process.env.CACHE_PLAN_TTL_DAYS ?? DEFAULT_PLAN_TTL_DAYS);
  return Number.isFinite(days) ? days * 86400000 : DEFAULT_PLAN_TTL_DAYS * 86400000;
}

/**
 * Determine cache directory based on XDG or OS defaults
 */
function getCacheDir() {
  // Explicit override
  if (process.env.CACHE_DIR) {
    return process.env.CACHE_DIR;
  }

  // XDG Base Directory
  if (process.env.XDG_CACHE_HOME) {
    return path.join(process.env.XDG_CACHE_HOME, 'ibr');
  }

  // OS defaults
  const home = os.homedir();
  const platform = process.platform;

  if (platform === 'darwin') {
    // macOS: ~/Library/Caches
    return path.join(home, 'Library', 'Caches', 'ibr');
  } else if (platform === 'win32') {
    // Windows: %LOCALAPPDATA%
    return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'ibr', 'cache');
  } else {
    // Linux/Unix: ~/.cache
    return path.join(home, '.cache', 'ibr');
  }
}

const CACHE_DIR = getCacheDir();

export class CacheManager {
  constructor() {
    this.enabled = CACHE_ENABLED;
    this.cacheDir = path.resolve(CACHE_DIR);
    this.initialized = false;
  }

  /**
   * Initialize cache directory
   */
  async init() {
    if (!this.enabled || this.initialized) return;

    try {
      await fs.mkdir(this.cacheDir, { recursive: true });
      for (const type of ['find', 'action', 'extract', 'plan']) {
        await fs.mkdir(path.join(this.cacheDir, type), { recursive: true });
      }
      this.initialized = true;
      logger.debug('Cache manager initialized', { cacheDir: this.cacheDir });
    } catch (error) {
      logger.warn('Failed to initialize cache', { error: error.message });
      this.enabled = false;
    }
  }

  /**
   * Generate cache key from URL, prompt, and type
   */
  generateKey(url, prompt, type) {
    const normalized = `${this._normalizeUrl(url)}:${type}:${this._normalizePrompt(prompt)}`;
    return crypto.createHash('sha256').update(normalized).digest('hex');
  }

  /**
   * Task-plan key: exact user task text (whitespace trimmed + collapsed only,
   * case and punctuation kept) + model/provider + parser-prompt version + ibr
   * version. Any change in those is a miss.
   */
  generatePlanKey({ text, provider = '', model = '', promptVersion = '', version = '' }) {
    const normalized = String(text).trim().replace(/\s+/g, ' ');
    return crypto.createHash('sha256')
      .update(JSON.stringify({ t: 'plan', text: normalized, provider, model, promptVersion, version }))
      .digest('hex');
  }

  /**
   * Layout-family key (extract maps shared across ids): origin + inferred URL
   * pattern + prompt + layout signature. The signature is part of the key, so
   * each layout of a family has its own entry (no overwrite thrash).
   * Null when the URL has no wildcard segment or no signature is given.
   */
  generateFamilyKey(url, prompt, layoutSig) {
    const pattern = inferUrlPattern(url);
    if (!pattern || !layoutSig) return null;
    const normalized = `${pattern}:extract-family:${this._normalizePrompt(prompt)}:${layoutSig}`;
    return crypto.createHash('sha256').update(normalized).digest('hex');
  }

  /** Inferred family URL pattern, or null. */
  familyPattern(url) {
    return inferUrlPattern(url);
  }

  /** Normalized URL identity (origin+path, no query/fragment/trailing slash). */
  urlIdentity(url) {
    return this._normalizeUrl(url);
  }

  /**
   * Shallow-merge `patch` into entry.metadata (one level deep for object
   * values, e.g. { family: { verified: true } }).
   */
  async updateMetadata(type, cacheKey, patch) {
    if (!this.enabled || !this.initialized) return;
    try {
      const entry = await this.get(type, cacheKey);
      if (!entry) return;
      for (const [k, v] of Object.entries(patch)) {
        entry.metadata[k] = v && typeof v === 'object' && !Array.isArray(v)
          ? { ...(entry.metadata[k] || {}), ...v }
          : v;
      }
      await fs.writeFile(path.join(this.cacheDir, type, `${cacheKey}.json`), redactedJson(entry, 2));
    } catch (error) {
      logger.debug('Failed to update cache metadata', { error: error.message });
    }
  }

  /** Delete an entry. */
  async invalidate(type, cacheKey) {
    if (!this.enabled || !this.initialized) return;
    await this._delete(type, cacheKey);
  }

  /**
   * Get cached entry
   */
  async get(type, cacheKey) {
    this.lastMissReason = null; // why the last get() missed: 'ttl_expired' | 'failure_limit'
    if (!this.enabled || !this.initialized) return null;

    try {
      const filePath = path.join(this.cacheDir, type, `${cacheKey}.json`);
      const content = await fs.readFile(filePath, 'utf-8');
      const entry = JSON.parse(content);

      // Check if too many failures
      if (entry.metadata.failureCount >= MAX_FAILURES) {
        logger.debug('Cache entry invalidated by failures', { cacheKey: cacheKey.substring(0, 8) });
        this.lastMissReason = 'failure_limit';
        await this._delete(type, cacheKey);
        return null;
      }

      // Extract maps and task plans expire; find/action entries do not.
      const ttl = type === 'extract' ? getExtractTtlMs()
        : type === 'plan' ? getPlanTtlMs()
        : null;
      // TTL days <=0: never expire (kept until failure-count delete)
      if (ttl !== null && ttl > 0) {
        const created = Date.parse(entry.metadata.createdAt);
        if (Number.isFinite(created) && Date.now() - created > ttl) {
          logger.debug('Cache entry expired', { cacheKey: cacheKey.substring(0, 8) });
          this.lastMissReason = 'ttl_expired';
          await this._delete(type, cacheKey);
          return null;
        }
      }

      return entry;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        logger.debug('Cache read error', { error: error.message });
        // Delete corrupted cache file
        try {
          await this._delete(type, cacheKey);
        } catch (e) {
          // Ignore delete errors
        }
      }
      return null;
    }
  }

  /**
   * Set cached entry
   */
  async set(type, cacheKey, entry) {
    if (!this.enabled || !this.initialized) return;

    try {
      const filePath = path.join(this.cacheDir, type, `${cacheKey}.json`);
      const data = {
        ...entry,
        metadata: {
          createdAt: new Date().toISOString(),
          lastUsedAt: new Date().toISOString(),
          successCount: 0,
          failureCount: 0,
          ...entry.metadata
        }
      };
      await fs.writeFile(filePath, redactedJson(data, 2));
      logger.debug('Cache entry created', { type, cacheKey: cacheKey.substring(0, 8) });
    } catch (error) {
      logger.debug('Cache write error', { error: error.message });
    }
  }

  /**
   * Record successful cache usage
   */
  async recordSuccess(type, cacheKey) {
    if (!this.enabled || !this.initialized) return;

    try {
      const entry = await this.get(type, cacheKey);
      if (entry) {
        entry.metadata.successCount++;
        entry.metadata.lastUsedAt = new Date().toISOString();
        const filePath = path.join(this.cacheDir, type, `${cacheKey}.json`);
        await fs.writeFile(filePath, redactedJson(entry, 2));
      }
    } catch (error) {
      logger.debug('Failed to record cache success', { error: error.message });
    }
  }

  /**
   * Record cache miss/failure
   */
  async recordFailure(type, cacheKey) {
    if (!this.enabled || !this.initialized) return;

    try {
      const entry = await this.get(type, cacheKey);
      if (entry) {
        entry.metadata.failureCount++;
        const filePath = path.join(this.cacheDir, type, `${cacheKey}.json`);
        await fs.writeFile(filePath, redactedJson(entry, 2));

        if (entry.metadata.failureCount >= MAX_FAILURES) {
          logger.debug('Cache entry invalidated', { cacheKey: cacheKey.substring(0, 8) });
          await this._delete(type, cacheKey);
        }
      }
    } catch (error) {
      logger.debug('Failed to record cache failure', { error: error.message });
    }
  }

  /**
   * Delete cache entry
   */
  async _delete(type, cacheKey) {
    try {
      const filePath = path.join(this.cacheDir, type, `${cacheKey}.json`);
      await fs.unlink(filePath);
    } catch (error) {
      // Ignore delete errors
    }
  }

  /**
   * Normalize URL for consistent caching
   */
  _normalizeUrl(url) {
    try {
      const parsed = new URL(url);
      // Keep origin and path, remove query/fragment
      return `${parsed.origin}${parsed.pathname}`.replace(/\/$/, '');
    } catch {
      return url;
    }
  }

  /**
   * Normalize prompt for consistent caching
   */
  _normalizePrompt(prompt) {
    return prompt
      .toLowerCase()
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/[^\w\s-]/g, '');
  }

  /**
   * Clear all cache
   */
  async clearAll() {
    if (!this.initialized) return;

    try {
      await fs.rm(this.cacheDir, { recursive: true, force: true });
      await this.init();
      logger.info('Cache cleared');
    } catch (error) {
      logger.warn('Failed to clear cache', { error: error.message });
    }
  }

  /**
   * Get cache stats
   */
  async getStats() {
    if (!this.initialized) return null;

    try {
      let totalEntries = 0;
      let totalSize = 0;

      for (const type of ['find', 'action', 'extract', 'plan']) {
        const typeDir = path.join(this.cacheDir, type);
        const files = await fs.readdir(typeDir);

        for (const file of files) {
          totalEntries++;
          const filePath = path.join(typeDir, file);
          const stat = await fs.stat(filePath);
          totalSize += stat.size;
        }
      }

      return {
        enabled: this.enabled,
        cacheDir: this.cacheDir,
        totalEntries,
        totalSize: `${(totalSize / 1024).toFixed(2)} KB`
      };
    } catch (error) {
      logger.debug('Failed to get cache stats', { error: error.message });
      return null;
    }
  }
}

export default CacheManager;
