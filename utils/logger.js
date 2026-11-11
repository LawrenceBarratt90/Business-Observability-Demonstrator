import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LEVEL_ORDER = { debug: 0, info: 1, warn: 2, error: 3 };
const MIN_LEVEL = (process.env.LOG_LEVEL || 'info').toLowerCase();

const logDir = path.resolve(__dirname, '..', 'logs');
if (!fs.existsSync(logDir)) {
  fs.mkdirSync(logDir, { recursive: true });
}

const logStream = fs.createWriteStream(path.join(logDir, 'agents.log'), { flags: 'a' });

function shouldLog(level) {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[MIN_LEVEL];
}

const COLORS = {
  debug: '\x1b[90m',
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
};
const RESET = '\x1b[0m';
const AGENT_ICONS = {
  nemesis: '👹',
  fixit: '🔧',
  librarian: '📚',
  system: '⚙️',
  otel: '📡',
  'nemesis-scheduler': '🤖',
  'problem-detector': '🔍',
  'dt-events': '📊',
  'workflow-webhook': '🔗',
  finance: '💰',
  operations: '⚙️',
  support: '🛟',
  ceo: '👔',
  grail: '🔎',
};

function formatConsole(entry) {
  const icon = AGENT_ICONS[entry.agent] || '⚙️';
  const color = COLORS[entry.level] || '';
  const ts = entry.timestamp.split('T')[1]?.replace('Z', '') ?? entry.timestamp;
  const dataStr = entry.data ? ` ${JSON.stringify(entry.data)}` : '';
  return `${color}[${ts}] ${icon} [${entry.agent}] ${entry.level.toUpperCase()}: ${entry.message}${dataStr}${RESET}`;
}

function log(level, agent, message, data) {
  if (!shouldLog(level)) {
    return;
  }

  const entry = {
    timestamp: new Date().toISOString(),
    level,
    agent,
    message,
    ...(data ? { data } : {}),
  };

  logStream.write(`${JSON.stringify(entry)}\n`);
  const consoleFn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  consoleFn(formatConsole(entry));
}

export function createLogger(agent) {
  return {
    debug: (msg, data) => log('debug', agent, msg, data),
    info: (msg, data) => log('info', agent, msg, data),
    warn: (msg, data) => log('warn', agent, msg, data),
    error: (msg, data) => log('error', agent, msg, data),
  };
}

export default createLogger;
