/** Missing/invalid settings fail quiet at info, including production; debug remains an explicit opt-in. */
const LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });
export function shouldLog(level, env = process.env) {
  const configured = String(env.LOG_LEVEL || 'info').trim().toLowerCase();
  const threshold = LEVELS[configured] ?? LEVELS.info;
  return (LEVELS[level] ?? LEVELS.info) >= threshold;
}
