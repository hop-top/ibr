import winston from 'winston';
import path from 'path';
import { mkdirSync, existsSync, writeSync } from 'fs';
import { redact, redactDeep } from './secrets.js';

// Define log levels
const levels = {
  error: 0,
  warn: 1,
  info: 2,
  http: 3,
  debug: 4,
};

// Define colors for different log levels
const colors = {
  error: 'red',
  warn: 'yellow',
  info: 'green',
  http: 'magenta',
  debug: 'blue',
};

// Add colors to winston
winston.addColors(colors);

// Format for console logs
const consoleFormat = winston.format.combine(
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.colorize({ all: true }),
  winston.format.printf(
    (info) => {
      const { timestamp, level, message, ...meta } = info;
      const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
      return `${timestamp} ${level}: ${message}${metaStr}`;
    }
  )
);

// Format for file logs (JSON format)
const fileFormat = winston.format.combine(
  winston.format.timestamp(),
  winston.format.json()
);

// Terminal sink for uncaught exceptions / unhandled rejections. winston's
// exception/rejection handlers write only to log files and then exit 1, so a
// module-load failure (e.g. a missing node_modules beside the SEA binary)
// used to end as a silent exit with no terminal output. This listener runs
// first (prependListener) and writes synchronously to stderr, with a hint for
// dependency-load errors; winston still logs to file and performs the exit.
const DEP_LOAD_ERROR = /Cannot find module|MODULE_NOT_FOUND|ERR_DLOPEN_FAILED|NODE_MODULE_VERSION/;

export function formatFatal(kind, err) {
  const detail = (err && err.stack) || (err && err.message) || String(err);
  let out = `${kind}: ${detail}\n`;
  if (DEP_LOAD_ERROR.test(`${err && err.code} ${detail}`)) {
    out += 'hint: runtime dependency failed to load; run "pnpm install" in a checkout (or "npm rebuild" for a global install) ' +
      'in the directory holding node_modules beside the ibr binary\n';
  }
  return out;
}

function writeFatal(kind, err) {
  try {
    writeSync(2, formatFatal(kind, err));
  } catch {
    // stderr unusable; nothing more to do.
  }
}
process.prependListener('uncaughtException', (err) => writeFatal('uncaughtException', err));
process.prependListener('unhandledRejection', (err) => writeFatal('unhandledRejection', err));

// Create logs directory before File transports open their streams
const logsDir = path.join(process.cwd(), 'logs');
if (!existsSync(logsDir)) {
  mkdirSync(logsDir, { recursive: true });
}

// Create logger instance
// Scrub secret values (see utils/secrets.js) from every record before any
// transport sees it: message, stack, and structured meta.
const redactSecrets = winston.format((info) => {
  if (typeof info.message === 'string') info.message = redact(info.message);
  if (typeof info.stack === 'string') info.stack = redact(info.stack);
  for (const key of Object.keys(info)) {
    if (key === 'message' || key === 'stack' || key === 'level') continue;
    info[key] = redactDeep(info[key]);
  }
  return info;
});

const logger = winston.createLogger({
  level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  levels,
  format: winston.format.combine(
    winston.format.errors({ stack: true }),
    winston.format.splat(),
    // after splat: splat re-merges the original meta args
    redactSecrets(),
    winston.format.json()
  ),
  defaultMeta: { service: 'ibr' },
  transports: [
    // Console transport
    new winston.transports.Console({
      format: consoleFormat,
    }),
    // File transport for errors
    new winston.transports.File({
      filename: path.join(process.cwd(), 'logs/error.log'),
      level: 'error',
      format: fileFormat,
    }),
    // File transport for all logs
    new winston.transports.File({
      filename: path.join(process.cwd(), 'logs/combined.log'),
      format: fileFormat,
    }),
  ],
  exceptionHandlers: [
    new winston.transports.File({
      filename: path.join(process.cwd(), 'logs/exceptions.log'),
    }),
  ],
  rejectionHandlers: [
    new winston.transports.File({
      filename: path.join(process.cwd(), 'logs/rejections.log'),
    }),
  ],
});

export default logger;
