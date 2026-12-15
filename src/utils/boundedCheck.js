/**
 * Upper bound for each scorer check on the target. Playwright's isEnabled
 * waits for a match (30 s default) and isVisible ignores its timeout, so a
 * locator that matches nothing would otherwise stall every scorer step.
 */
export const TARGET_CHECK_TIMEOUT_MS = 2000;

/**
 * Run one locator state check with a hard bound. A timeout (the option or
 * the race) counts as false; any other error propagates.
 */
export async function boundedCheck(check, timeoutMs = TARGET_CHECK_TIMEOUT_MS) {
  let timer;
  const expired = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try {
    return await Promise.race([check({ timeout: timeoutMs }), expired]);
  } catch (err) {
    if (err?.name === 'TimeoutError') return false;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
