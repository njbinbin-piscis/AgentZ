/**
 * Sandboxed Webview builder for AgentZ Native Plugins.
 *
 * Strictly separate from VS Code's `acquireVsCodeApi`: injects a typed
 * `window.acquireAgentZPluginApi()` shim communicating over a dedicated
 * `__agentzNativePlugin` postMessage channel inside an opaque-origin iframe
 * (`sandbox="allow-scripts"`, no `allow-same-origin`, strict CSP).
 */
import { appCspNonce, isBoundedWebviewMessage } from "../extensions/ui/webviewSecurity";

export { isBoundedWebviewMessage };

function injectNonceIntoTags(
  html: string,
  nonce: string | undefined,
  scriptsEnabled: boolean,
  resourceToken: string | undefined,
): string {
  if (!nonce) return html;
  const attrPattern = /\s*([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/y;
  let output = "";
  let offset = 0;

  while (offset < html.length) {
    const start = html.indexOf("<", offset);
    if (start < 0) return output + html.slice(offset);
    output += html.slice(offset, start);

    if (html.startsWith("<!--", start)) {
      const endComment = html.indexOf("-->", start + 4);
      const end = endComment < 0 ? html.length : endComment + 3;
      output += html.slice(start, end);
      offset = end;
      continue;
    }

    const opening = html.slice(start).match(/^<(script|style)\b/i);
    if (!opening) {
      output += "<";
      offset = start + 1;
      continue;
    }

    const tag = opening[1].toLowerCase();
    let end = start + opening[0].length;
    let quote = "";
    while (end < html.length) {
      const ch = html[end++];
      if (quote) {
        if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        break;
      }
    }

    let element = html.slice(start, end);
    const attrsText = element.slice(opening[0].length, -1);
    const closing = /^\s*\//.test(attrsText);
    const parsedAttrs: Array<{ name: string; value: string; start: number; end: number }> = [];
    let p = 0;
    while (p < attrsText.length) {
      attrPattern.lastIndex = p;
      const m = attrPattern.exec(attrsText);
      if (!m) break;
      parsedAttrs.push({
        name: m[1].toLowerCase(),
        value: m[2] ?? m[3] ?? m[4] ?? "",
        start: p,
        end: attrPattern.lastIndex,
      });
      p = attrPattern.lastIndex;
    }

    const srcAttr = tag === "script" ? parsedAttrs.find((a) => a.name === "src") : undefined;
    const externalScript = Boolean(srcAttr);
    const scopedExternal =
      Boolean(resourceToken) &&
      Boolean(srcAttr) &&
      srcAttr!.value.startsWith(`agentz-resource://localhost/${resourceToken}/`) &&
      /^[A-Za-z0-9_-]+$/.test(
        srcAttr!.value.slice(`agentz-resource://localhost/${resourceToken}/`.length),
      );

    const shouldNonce =
      !closing &&
      (tag === "style" || (tag === "script" && scriptsEnabled && (!externalScript || scopedExternal)));

    if (shouldNonce || externalScript) {
      let clean = attrsText;
      for (const attr of parsedAttrs.slice().reverse()) {
        if (attr.name === "nonce") {
          clean = clean.slice(0, attr.start) + clean.slice(attr.end);
        }
      }
      element = element.slice(0, opening[0].length) + clean + ">";
    }
    if (shouldNonce) {
      element = element.slice(0, -1) + ` nonce="${nonce}">`;
    }

    output += element;
    offset = end;

    if ((tag === "script" || tag === "style") && !closing) {
      const close = html.toLowerCase().indexOf(`</${tag}`, offset);
      if (close < 0) return output + html.slice(offset);
      output += html.slice(offset, close);
      offset = close;
    }
  }
  return output;
}

/**
 * Build isolated `srcDoc` for a native plugin Webview with `acquireAgentZPluginApi()`.
 */
export function buildNativePluginSrcDoc(
  html: string,
  enableScripts: boolean,
  resourceToken?: string,
  nonce = appCspNonce(),
): string {
  const validNonce =
    nonce && /^[A-Za-z0-9+/_=-]{16,128}$/.test(nonce) ? nonce : undefined;
  const scriptsAllowed = enableScripts && Boolean(validNonce);
  const validToken =
    resourceToken &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(resourceToken)
      ? resourceToken
      : undefined;

  const csp = [
    "default-src 'none'",
    `script-src ${scriptsAllowed ? `'nonce-${validNonce}'` : "'none'"}`,
    `style-src ${validNonce ? `'nonce-${validNonce}'` : "'none'"} 'unsafe-inline' agentz-resource: http://agentz-resource.localhost`,
    "img-src data: blob: agentz-resource: http://agentz-resource.localhost",
    "font-src data: agentz-resource: http://agentz-resource.localhost",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");

  const policy = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;

  const shim = scriptsAllowed
    ? `<script nonce="${validNonce}">(function(){
  let acquired = false;
  let seq = 0;
  let docState = null;
  const pending = new Map();
  const docListeners = new Set();
  const eventListeners = new Set();

  function callHost(method, params) {
    return new Promise((resolve, reject) => {
      const id = 'req-' + (++seq);
      pending.set(id, { resolve, reject });
      parent.postMessage({ __agentzNativePlugin: true, kind: 'rpc.req', id, method, params: params || {} }, '*');
    });
  }

  window.addEventListener('message', (event) => {
    const d = event.data;
    if (!d || typeof d !== 'object' || d.__agentzNativePlugin !== true) return;
    if (d.kind === 'rpc.res') {
      const entry = pending.get(d.id);
      if (!entry) return;
      pending.delete(d.id);
      if (d.ok) entry.resolve(d.result);
      else entry.reject(new Error(d.error || 'Host RPC error'));
    } else if (d.kind === 'host.document') {
      docState = d.document;
      for (const fn of docListeners) { try { fn(docState); } catch {} }
    } else if (d.kind === 'host.event') {
      for (const fn of eventListeners) { try { fn(d.event, d.payload); } catch {} }
    }
  });

  const api = Object.freeze({
    apiVersion: '1.0.0',
    ready: () => parent.postMessage({ __agentzNativePlugin: true, kind: 'ui.ready' }, '*'),
    getDocument: () => docState,
    onDocumentChange: (fn) => {
      docListeners.add(fn);
      if (docState) { try { fn(docState); } catch {} }
      return () => docListeners.delete(fn);
    },
    onEvent: (fn) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    proposeEdit: (content, baseRevision, summary) =>
      callHost('documents.proposeEdit', { content, baseRevision, summary }),
    openLocation: (path, line, column) =>
      callHost('editor.openLocation', { path, line, column }),
    runJob: (jobId, params) =>
      callHost('jobs.run', { jobId, params: params || {} }),
    proposeArtifact: (artifact) =>
      callHost('artifacts.propose', { artifact }),
    requestPermission: (permission) =>
      callHost('permissions.request', { permission }),
    emitViewSpec: (spec) =>
      callHost('view.emitViewSpec', { spec }),
  });

  Object.defineProperty(window, 'acquireAgentZPluginApi', {
    value: () => {
      if (acquired) throw new Error('acquireAgentZPluginApi may only be called once');
      acquired = true;
      return api;
    },
    writable: false,
    configurable: false,
  });
})();</script>`
    : "";

  const noncedHtml = injectNonceIntoTags(html, validNonce, scriptsAllowed, validToken);
  const doctype = noncedHtml.match(/^\s*<!doctype\b[^>]*>/i)?.[0] ?? "";
  const body = doctype ? noncedHtml.slice(doctype.length) : noncedHtml;
  return `${doctype}<html><head>${policy}${shim}</head><body>${body}</body></html>`;
}
