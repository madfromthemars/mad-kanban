// `obsidian` for test/e2eSecurity.ts: requestUrl over fetch, Notice records its text.
export const notices = [];
export class Notice {
  constructor(msg) {
    notices.push(typeof msg === 'string' ? msg : '[fragment]');
  }
}
export async function requestUrl({ url, method = 'GET', headers, body }) {
  const res = await fetch(url, { method, headers, body });
  const buf = await res.arrayBuffer();
  const text = new TextDecoder().decode(buf);
  return {
    status: res.status,
    arrayBuffer: buf,
    text,
    get json() {
      return JSON.parse(text);
    },
  };
}
export const moment = () => ({});
