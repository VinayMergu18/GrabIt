const streamChannel = new BroadcastChannel('worker_service');
const ChannelEnum = {
  FromServiceToWorker: 2,
  FromWorkerToService: 3
};

function sendToService(message) {
  streamChannel.postMessage({
    channel: ChannelEnum.FromWorkerToService,
    msg: message
  });
}

let streamWorker = null;

function startStreamWorker() {
  if (streamWorker) return;

  let worker;
  try {
    worker = new Worker(
      chrome.runtime.getURL('scripts/stream-worker/main.js'),
      { type: 'module' }
    );
  } catch (error) {
    sendToService({
      name: 'worker_host_error',
      data: { error: error?.message || String(error) }
    });
    return;
  }
  streamWorker = worker;

  worker.onerror = event => {
    event.preventDefault();
    const error = event.message || 'The LibAV stream worker stopped unexpectedly.';
    console.error('[GrabIt] LibAV worker error:', error);
    if (streamWorker === worker) streamWorker = null;
    worker.terminate();
    sendToService({
      name: 'worker_host_error',
      data: { error }
    });
  };

  worker.onmessageerror = event => {
    console.error('[GrabIt] LibAV worker message error:', event);
  };
}

async function handleCreateBlobUrl(data) {
  const { request_id: requestId, filename } = data || {};
  if (!requestId || typeof filename !== 'string' || !filename.trim()) {
    throw new Error('Missing request ID or OPFS filename.');
  }

  try {
    const root = await navigator.storage.getDirectory();
    const fileHandle = await root.getFileHandle(filename);
    const blobUrl = URL.createObjectURL(await fileHandle.getFile());
    sendToService({
      name: 'blob_url_from_file',
      data: { request_id: requestId, blob_url: blobUrl }
    });
  } catch (error) {
    sendToService({
      name: 'blob_url_from_file',
      data: {
        request_id: requestId,
        error: error?.message || String(error)
      }
    });
  }
}

streamChannel.addEventListener('message', async event => {
  if (event.data?.channel !== ChannelEnum.FromServiceToWorker) return;

  const message = event.data.msg;
  if (message?.name === 'create_blob_url_from_file') {
    try {
      await handleCreateBlobUrl(message.data);
    } catch (error) {
      console.error('[GrabIt] Could not create OPFS Blob URL:', error);
    }
    return;
  }

  if (message?.name === 'revoke_blob_url') {
    const blobUrl = message.data?.blob_url;
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    return;
  }

  if (message?.name === 'restart_worker') {
    startStreamWorker();
  }
});

startStreamWorker();
