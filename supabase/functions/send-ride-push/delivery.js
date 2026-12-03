const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function classifyRideEvent(payload) {
  if (!payload || payload.schema !== 'public' || payload.table !== 'rides' ||
      !['INSERT', 'UPDATE'].includes(payload.type) || !uuid.test(payload.record?.id || '') ||
      (payload.type === 'UPDATE' && (!payload.old_record || payload.old_record.id !== payload.record.id))) {
    throw new Error('INVALID_WEBHOOK');
  }
  const { type, record, old_record: old } = payload;
  if (type === 'INSERT') return record.status === 'REQUESTED' ? 'NEW_RIDE' : null;
  if (old.status === record.status) return null;
  if (old.status === 'REQUESTED' && record.status === 'ACCEPTED') return 'RIDE_ACCEPTED';
  if (old.status === 'ACCEPTED' && record.status === 'DRIVER_ARRIVING') return 'DRIVER_ARRIVING';
  if (old.status === 'DRIVER_ARRIVING' && record.status === 'DRIVER_ARRIVED') return 'DRIVER_ARRIVED';
  if (record.status === 'CANCELLED' && record.driver_id) return 'RIDE_CANCELLED';
  if (record.status === 'COMPLETED') return 'RIDE_COMPLETED';
  return null;
}

export async function mapLimited(items, work, concurrency = 8) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}

export async function sendWithRetry(send, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 0; ; attempt++) {
    try { return await send(); }
    catch (error) {
      const retryable = !error.statusCode || error.statusCode === 429 || error.statusCode >= 500;
      if (!retryable || attempt >= 2) throw error;
      await wait(250 * 2 ** attempt);
    }
  }
}
