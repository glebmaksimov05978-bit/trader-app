import { createHash } from 'node:crypto';

// Same signal in a retry, replay or scheduled pass always targets one document.
export function paperId(uid, trade) {
  return createHash('sha256').update(JSON.stringify([uid, trade.ticker.toUpperCase(),
    trade.entryStrategyId || '', trade.entryTimeframe, new Date(trade.openedAt).toISOString()])).digest('hex');
}
