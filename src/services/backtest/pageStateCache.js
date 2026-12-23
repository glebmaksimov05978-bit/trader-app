// Состояние живёт при переходах по разделам в рамках одного входа.
// Смена объекта исключает запись запоздалых результатов в новый кабинет.
let session;

export function resetBacktestPageCache() {
  session = undefined;
}

export function getBacktestPageCache(uid) {
  if (!uid) return {};
  if (session?.uid !== uid) session = { uid, state: {} };
  return session.state;
}
