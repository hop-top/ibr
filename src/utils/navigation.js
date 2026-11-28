import logger from './logger.js';
import { NAV_SETTLE_MS } from './constants.js';

/**
 * Navigate to `url` and let the page settle.
 *
 * Waits for the `load` event (bounded by the page's navigation timeout),
 * then for network idle bounded by `settleMs`. A page that never goes idle
 * (long-polling, analytics beacons) proceeds once the cap elapses; a page
 * that goes idle sooner is not delayed. Navigation failures propagate.
 *
 * @param {import('playwright').Page} page
 * @param {string} url
 * @param {{ settleMs?: number }} [opts]
 */
export async function navigateAndSettle(page, url, { settleMs = NAV_SETTLE_MS } = {}) {
  await page.goto(url, { waitUntil: 'load' });
  if (settleMs <= 0) return;
  try {
    await page.waitForLoadState('networkidle', { timeout: settleMs });
  } catch (err) {
    if (err?.name !== 'TimeoutError') throw err;
    logger.debug('Navigation settle cap reached before network idle', { url, settleMs });
  }
}
