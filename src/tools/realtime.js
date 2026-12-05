import { z } from 'zod';
import { jsonResult } from './_format.js';
import { classifySnapshotException, realtimeSnapshot } from '../core/realtime.js';
import { withTopologyMutationLock } from '../core/topology-lock.js';

export function registerRealtimeTools(server) {
  server.registerTool('realtime_snapshot', {
    description: 'Read recent resident panes at their existing resolutions without symbol switching. For a different timeframe or full history, use data_get_ohlcv on any attached chart, workers included.',
    inputSchema: {
      symbols: z.array(z.string()).optional().describe('Optional symbols/expressions. A bare ticker may resolve to one unique exchange-qualified resident symbol; formulas require exact matching. Do not combine with handles/groups.'),
      handles: z.array(z.string()).optional().describe('Optional logical worker handles from worker_status. Do not combine with symbols.'),
      groups: z.array(z.string()).optional().describe('Optional logical worker groups from worker_status. Do not combine with symbols.'),
      mode: z.enum(['fast', 'decision']).optional().describe('fast = compact current state; decision = defaults to more bars and study values.'),
      bars: z.coerce.number().int().min(1).max(100).optional().describe('Recent bars per pane (default 1 in fast, 12 in decision; max 100).'),
      include_studies: z.coerce.boolean().optional().describe('Include visible study data-window values (default false in fast, true in decision).'),
      study_filters: z.array(z.string()).optional().describe('Optional case-insensitive study-name substrings. Empty means all visible studies when include_studies=true.'),
      stale_after_ms: z.coerce.number().min(0).optional().describe('Decision-useful last-trade freshness threshold (default 5000 ms). Source age is measured when DTV reads it; gateway/tool turnaround is not included. Bid/ask freshness remains unknown without a source timestamp.'),
      consumer: z.enum(['trade_spine','trade_alert','morning_brief','agent','unattributed']).optional().describe('Optional self-declared consumer for durable usage audit. Does not authenticate the caller.'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    try { return jsonResult(await withTopologyMutationLock('realtime_snapshot', () => realtimeSnapshot(args), { timeoutMs: 60_000 })); }
    catch (err) { return jsonResult({ success: false, error_code: classifySnapshotException(err), error: err.message }, true); }
  });
}
