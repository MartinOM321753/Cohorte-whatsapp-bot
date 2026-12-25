import pino from 'pino';

const root = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport:
    process.env.NODE_ENV !== 'production'
      ? { target: 'pino-pretty', options: { colorize: true } }
      : undefined,
});

export function getLogger(name: string) {
  return root.child({ module: name });
}

export default root;
