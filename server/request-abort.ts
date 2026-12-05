import type http from 'node:http';

export interface RequestAbortWatch {
  signal: AbortSignal;
  dispose(): void;
}

/** Combines request disconnect and service shutdown with any task-specific signals. */
export function watchRequestAbort(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ...externalSignals: Array<AbortSignal | undefined>
): RequestAbortWatch {
  const disconnected = new AbortController();
  const abort = () => disconnected.abort();
  const onResponseClose = () => { if (!res.writableEnded) abort(); };
  req.once('aborted', abort);
  res.once('close', onResponseClose);
  if (req.aborted || res.destroyed) abort();
  const signals = [disconnected.signal, ...externalSignals.filter((signal): signal is AbortSignal => Boolean(signal))];
  return {
    signal: signals.length === 1 ? disconnected.signal : AbortSignal.any(signals),
    dispose() {
      req.removeListener('aborted', abort);
      res.removeListener('close', onResponseClose);
    },
  };
}
