// Add the existing Russian public root for anonymous ISS GET requests only.
// Firebase, Telegram, GitHub and broker connections retain Node's standard trust store.
import { readFileSync } from 'node:fs';
import { createHash, X509Certificate } from 'node:crypto';
import { get, Agent } from 'node:https';
import { rootCertificates } from 'node:tls';

const pem = readFileSync(new URL('./moex-root.crt', import.meta.url), 'utf8').replace(/\r/g, '');
if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || !new X509Certificate(pem).ca ||
    createHash('sha256').update(pem).digest('hex') !== 'aa800ef345422d6158c6fafe1c06c429dbda21c3df4bb1ccb45a920ec1111399') {
  throw new Error('Проверьте корневой сертификат и настройки TLS');
}
const agent = new Agent({ ca: [...rootCertificates, pem], keepAlive: true, rejectUnauthorized: true });
const original = globalThis.fetch;
globalThis.fetch = function (input, options = {}) {
  if (typeof input !== 'string' || !input.startsWith('https://iss.moex.com/')) return original(input, options);
  const url = new URL(input);
  if (url.origin !== 'https://iss.moex.com' || (options.method || 'GET') !== 'GET' || options.headers || options.body)
    return original(input, options);
  return new Promise((resolve, reject) => {
    const req = get(url, { agent, signal: options.signal || AbortSignal.timeout(20000) }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', chunk => {
        if ((size += chunk.length) > 32 * 1024 * 1024) res.destroy(new Error('ISS response too large'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve(new Response(size ? Buffer.concat(chunks) : null, { status: res.statusCode, headers: res.headers }));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
  });
};
