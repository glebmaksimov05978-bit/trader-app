// Только данные текущего кабинета. Старые общие ключи не читаем и не удаляем.
// UID должен приходить из авторизации, а не из редактируемого профиля.
export function accountStorage(uid, name, session = false) {
  const valid = typeof uid === 'string' && uid.trim().length > 0;
  const key = valid ? JSON.stringify(['traderpro.account.v1', uid, name]) : null;
  const storage = () => session ? window.sessionStorage : window.localStorage;
  return {
    read() {
      if (!key) return null;
      try { return storage().getItem(key); } catch { return null; }
    },
    save(value) {
      if (!key) return;
      try { storage().setItem(key, value); } catch { /* Хранилище недоступно. */ }
    },
    clear() {
      if (!key) return;
      try { storage().removeItem(key); } catch { /* Хранилище недоступно. */ }
    },
  };
}
