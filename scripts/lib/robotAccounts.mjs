// Legacy chat, broker relay and trade buttons belong to exactly one server-configured owner.
// New accounts opt into paper checks independently of external messengers.
export function legacyOwner(env = process.env) {
  const ids = [...new Set((env.ALERT_UIDS || '').split(',').map(x => x.trim()).filter(Boolean))];
  if (env.TRADER_OWNER_UID && ids.includes(env.TRADER_OWNER_UID)) return env.TRADER_OWNER_UID;
  return ids.length === 1 ? ids[0] : null;
}

export async function paperAccounts(db, env = process.env) {
  const ids = new Set((env.ALERT_UIDS || '').split(',').map(x => x.trim()).filter(Boolean));
  const optIn = await db.collection('users').where('paperAutomation', '==', true).get();
  for (const doc of optIn.docs) ids.add(doc.id);
  return [...ids];
}

export function personalFeed(profile, tf) {
  return ['M5', 'M15'].includes(tf) ? profile?.tinkoffToken || undefined : undefined;
}

export function issue(error) {
  const m = error?.message || '';
  if (/нужен личный токен/.test(m)) return 'для этого периода нужен личный токен Т-Банка';
  if (/Т-Банк/.test(m)) return 'нет свечей Т-Банка за нужный период';
  if (/устарели|нет свечей|слишком мало свечей/.test(m)) return 'нет свежих свечей';
  if (/MOEX|fetch|timeout|abort/i.test(m)) return 'не удалось загрузить данные биржи';
  return 'проверка не завершена';
}

export function assertFresh(rows, minutes, now = Date.now()) {
  const last = +new Date(rows?.at(-1)?.date);
  // A stale instrument must never trigger a new entry. Allow for the delayed ISS feed.
  if (!Number.isFinite(last) || last > now || now - last > (minutes + 30) * 60000) throw Error('Свечи устарели');
}
