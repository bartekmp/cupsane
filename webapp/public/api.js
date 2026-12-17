// Thin fetch wrapper. Every failure is thrown as ApiError with the server's
// { code, message } body, so callers can translate `code` via t('error.' + code).

export class ApiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

async function request(method, url, { json, body, signal, responseType = 'json' } = {}) {
  const init = { method, signal, body };
  if (json !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(json);
  }

  let response;
  try {
    response = await fetch(url, init);
  } catch (err) {
    if (err.name === 'AbortError') {
      throw err;
    }
    throw new ApiError('network', err.message);
  }

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new ApiError(error.code ?? 'internal', error.message ?? response.statusText);
  }
  if (response.status === 204) {
    return null;
  }
  if (responseType === 'arrayBuffer') {
    return response.arrayBuffer();
  }
  if (responseType === 'blob') {
    return response.blob();
  }
  return response.json();
}

export function listFiles() {
  return request('GET', '/api/files');
}

export function uploadFile(file, password) {
  const form = new FormData();
  // The server reads the password only if it precedes the file.
  if (password) {
    form.append('password', password);
  }
  form.append('file', file, file.name);
  return request('POST', '/api/files', { body: form });
}

export function patchFile(id, changes) {
  return request('PATCH', `/api/files/${encodeURIComponent(id)}`, { json: changes });
}

export function reorderFiles(ids) {
  return request('PUT', '/api/files/order', { json: { ids } });
}

export function deleteFile(id) {
  return request('DELETE', `/api/files/${encodeURIComponent(id)}`);
}

export function clearFiles() {
  return request('DELETE', '/api/files');
}

export function listPrinters() {
  return request('GET', '/api/printers');
}

export function renamePrinter(name, label) {
  return request('PATCH', `/api/printers/${encodeURIComponent(name)}`, { json: { label } });
}

export function getSupplies(name) {
  return request('GET', `/api/printers/${encodeURIComponent(name)}/supplies`);
}

export function getPrintDefaults() {
  return request('GET', '/api/print/defaults');
}

export function putPrintDefaults(printer, settings) {
  return request('PUT', '/api/print/defaults', { json: { printer, settings } });
}

export function discoverPrinters() {
  return request('GET', '/api/printers/discover');
}

export function probePrinter(address) {
  return request('POST', '/api/printers/probe', { json: { address } });
}

export function addPrinter(name, uri) {
  return request('POST', '/api/printers', { json: { name, uri } });
}

export function removePrinter(name) {
  return request('DELETE', `/api/printers/${encodeURIComponent(name)}`);
}

export function getPrinterOptions(name) {
  return request('GET', `/api/printers/${encodeURIComponent(name)}/options`);
}

export function previewPdf(job, signal) {
  return request('POST', '/api/preview', { json: job, signal, responseType: 'arrayBuffer' });
}

export function print(job) {
  return request('POST', '/api/print', { json: job });
}

export function listHistory() {
  return request('GET', '/api/history');
}

export function historyStatus() {
  return request('GET', '/api/history/status');
}

export function deleteHistoryEntry(id) {
  return request('DELETE', `/api/history/${encodeURIComponent(id)}`);
}

export function clearHistory() {
  return request('DELETE', '/api/history');
}

export function reprint(id) {
  return request('POST', `/api/history/${encodeURIComponent(id)}/reprint`);
}

export function historyFileUrl(id, n) {
  return `/api/history/${encodeURIComponent(id)}/files/${n}`;
}

export function historyJobUrl(id, n) {
  return `/api/history/${encodeURIComponent(id)}/jobs/${n}`;
}

export function getConfig() {
  return request('GET', '/api/config');
}

// ---------- scan ----------
// The scanner id goes in the query (GET) or the JSON body (POST), never in the path.

export function scanDevices({ refresh = false } = {}) {
  return request('GET', refresh ? '/api/scan/devices?refresh=1' : '/api/scan/devices');
}

export function getScanDefaults() {
  return request('GET', '/api/scan/defaults');
}

export function putScanDefaults(device, settings) {
  return request('PUT', '/api/scan/defaults', { json: { device, settings } });
}

export function scanOptions(device) {
  return request('GET', `/api/scan/options?device=${encodeURIComponent(device)}`);
}

// Resolves a JPEG Blob of the whole bed at low resolution.
export function scanPreview(device, settings, signal) {
  return request('POST', '/api/scan/preview', { json: { device, settings }, signal, responseType: 'blob' });
}

export function scanPage(device, settings) {
  return request('POST', '/api/scan/pages', { json: { device, settings } });
}

export function scanBatch() {
  return request('GET', '/api/scan/batch');
}

export function patchScanPage(id, edits) {
  return request('PATCH', `/api/scan/batch/pages/${encodeURIComponent(id)}`, { json: { edits } });
}

export function reorderScanPages(ids) {
  return request('POST', '/api/scan/batch/order', { json: { ids } });
}

export function deleteScanPage(id) {
  return request('DELETE', `/api/scan/batch/pages/${encodeURIComponent(id)}`);
}

export function clearScanBatch() {
  return request('DELETE', '/api/scan/batch');
}

// size: 'thumb' or 'full'; version changes after an edit so the browser refetches.
export function scanPageImageUrl(id, size, version) {
  const query = new URLSearchParams({ size, v: String(version) });
  return `/api/scan/batch/pages/${encodeURIComponent(id)}/image?${query}`;
}

// { format, quality, name, keepBatch } -> saved library entries.
export function saveScan(save) {
  return request('POST', '/api/scan/save', { json: save });
}

export function listScans() {
  return request('GET', '/api/scans');
}

export function scanFileUrl(id) {
  return `/api/scans/${encodeURIComponent(id)}/file`;
}

export function scanViewUrl(id) {
  return `/api/scans/${encodeURIComponent(id)}/view`;
}

export function scanThumbnailUrl(id) {
  return `/api/scans/${encodeURIComponent(id)}/thumbnail`;
}

export function renameScan(id, name) {
  return request('PATCH', `/api/scans/${encodeURIComponent(id)}`, { json: { name } });
}

export function deleteScan(id) {
  return request('DELETE', `/api/scans/${encodeURIComponent(id)}`);
}

export function clearScans() {
  return request('DELETE', '/api/scans');
}

export function printScan(id) {
  return request('POST', `/api/scans/${encodeURIComponent(id)}/print`);
}
